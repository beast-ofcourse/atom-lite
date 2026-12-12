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
    if (!existsSyncSafe(join(full, "check.cjs"))) continue;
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
  /** Optional transcript limits. Declared and parsed, but inert in this slice. */
  maxTurns?: number;
  maxToolCalls?: number;
}

/**
 * Read a task's optional manifest.json. A task without a manifest — or with an
 * unreadable one — is a regression task using the existing check-script flow.
 *
 * `referenceSolution`, `tags`, `maxTurns`, and `maxToolCalls` are optional and
 * inert here: the loader keeps them available to future tooling but grading in
 * this slice reads only `suite` and `graders`. Missing or malformed values are
 * ignored so old manifests keep working unchanged.
 */
export function loadManifest(taskDir: string): TaskManifest {
  try {
    const manifest = JSON.parse(
      readFileSync(join(taskDir, "manifest.json"), "utf8"),
    ) as {
      suite?: unknown;
      graders?: unknown;
      referenceSolution?: unknown;
      tags?: unknown;
      maxTurns?: unknown;
      maxToolCalls?: unknown;
    };
    const suite: EvalSuite =
      manifest?.suite === "capability" ? "capability" : "regression";
    const graders = Array.isArray(manifest?.graders)
      ? manifest.graders.filter(
          (g): g is GraderDeclaration =>
            !!g && typeof g === "object" && typeof g.type === "string",
        )
      : [];
    const optional: Partial<TaskManifest> = {};
    if (typeof manifest?.referenceSolution === "string") {
      optional.referenceSolution = manifest.referenceSolution;
    }
    if (Array.isArray(manifest?.tags)) {
      optional.tags = manifest.tags.filter(
        (tag): tag is string => typeof tag === "string",
      );
    }
    for (const key of ["maxTurns", "maxToolCalls"] as const) {
      const value = manifest?.[key];
      if (typeof value === "number" && Number.isFinite(value)) {
        optional[key] = value;
      }
    }
    return { suite, graders, ...optional };
  } catch {
    // no manifest or invalid JSON -> legacy regression behavior
    return { suite: "regression", graders: [] };
  }
}
