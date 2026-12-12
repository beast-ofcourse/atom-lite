import { cpSync, readdirSync, statSync, readFileSync } from "node:fs";
import { join, basename } from "node:path";
import type { EvalSuite } from "./types.js";
import type { GraderDeclaration } from "./graders.js";

export function discoverTasks(tasksDir: string): string[] {
  const out: string[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(tasksDir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const full = join(tasksDir, name);
    try {
      if (!statSync(full).isDirectory()) continue;
    } catch {
      continue;
    }
    if (!existsSyncSafe(join(full, "prompt.txt"))) continue;
    if (
      !existsSyncSafe(join(full, "check.cjs")) &&
      !existsSyncSafe(join(full, "manifest.json"))
    )
      continue;
    out.push(name);
  }
  return out.sort();
}

export function existsSyncSafe(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Workspace entries that carry shared or stale state. They are left out of
 * every trial copy so one trial can neither inherit another trial's files nor
 * start with an old git history or project-local agent state.
 */
const STRIPPED_FIXTURE_ENTRIES = new Set([".git", ".atom-lite"]);

/** Copy a task's workspace fixture into a fresh, isolated trial directory. */
export function copyFixture(workspaceSrc: string, dest: string): void {
  if (!existsSyncSafe(workspaceSrc)) return;
  cpSync(workspaceSrc, dest, {
    recursive: true,
    filter: (srcPath: string) =>
      !STRIPPED_FIXTURE_ENTRIES.has(basename(srcPath)),
  });
}

export interface TaskManifest {
  suite: EvalSuite;
  graders: GraderDeclaration[];
  /** Optional reference solution path, used when diagnosing a zero-score task. */
  referenceSolution?: string;
  /** Optional free-form labels. */
  tags?: string[];
}

export function loadManifest(taskDir: string): TaskManifest {
  const name = basename(taskDir);
  const fail = (reason: string): never => {
    throw new Error(`task "${name}": invalid manifest: ${reason}`);
  };
  const manifestPath = join(taskDir, "manifest.json");
  if (!existsSyncSafe(manifestPath)) {
    if (!existsSyncSafe(join(taskDir, "check.cjs"))) {
      fail("declares no graders and has no check.cjs");
    }
    return { suite: "regression", graders: [] };
  }
  let manifest: {
    suite?: unknown;
    graders?: unknown;
    referenceSolution?: unknown;
    tags?: unknown;
  };
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new Error(
      `task "${name}": invalid manifest: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    fail("manifest must be a JSON object");
  }
  for (const key of ["maxTurns", "maxToolCalls"] as const) {
    if (key in manifest) {
      fail(`field ${key} was removed; declare a ${key} grader instead`);
    }
  }
  if (
    manifest.suite !== undefined &&
    manifest.suite !== "regression" &&
    manifest.suite !== "capability"
  ) {
    fail(`suite must be "regression" or "capability"`);
  }
  const suite: EvalSuite =
    manifest.suite === "capability" ? "capability" : "regression";
  let graders: GraderDeclaration[] = [];
  if (manifest.graders !== undefined) {
    if (!Array.isArray(manifest.graders)) fail("graders must be an array");
    const rawGraders = manifest.graders as unknown[];
    graders = rawGraders.map((g: unknown, i: number) => {
      if (
        !g ||
        typeof g !== "object" ||
        typeof (g as { type?: unknown }).type !== "string"
      ) {
        fail(`grader at index ${i} must have a string type`);
      }
      return g as GraderDeclaration;
    });
  }
  if (graders.length === 0 && !existsSyncSafe(join(taskDir, "check.cjs"))) {
    fail("declares no graders and has no check.cjs");
  }
  const optional: Partial<TaskManifest> = {};
  if (typeof manifest.referenceSolution === "string") {
    optional.referenceSolution = manifest.referenceSolution;
  }
  if (Array.isArray(manifest.tags)) {
    optional.tags = manifest.tags.filter(
      (tag): tag is string => typeof tag === "string",
    );
  }
  return { suite, graders, ...optional };
}
