import { execFileSync } from "node:child_process";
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

export type PermissionDecision = "allow" | "ask" | "deny";

export interface EvalRuntimeDeclaration {
  mode?: "plan" | "yolo";
  approvals?: {
    mode: "ask" | "trusted" | "deny";
    decision?: "approve" | "deny" | "trust-session";
  };
  persona?: {
    name: string;
    body: string;
    permissions?: Record<string, Record<string, PermissionDecision>>;
    temperature?: number;
  };
  compaction?: {
    strategy?: "auto" | "summary" | "native";
    keepTokens?: number;
    buffer?: string | number | null;
  };
}

export interface TaskManifest {
  suite: EvalSuite;
  graders: GraderDeclaration[];
  /** Optional reference solution path, used when diagnosing a zero-score task. */
  referenceSolution?: string;
  /** Optional free-form labels. */
  tags?: string[];
  /** Optional runtime variation (mode, approvals, persona, compaction). */
  runtime?: EvalRuntimeDeclaration;
  /** Start the trial workspace as a git repository with an initial commit. */
  initGit?: boolean;
  /** Follow-up user turns sent after prompt.txt in the same session. */
  conversation?: string[];
}

export function gitCommitAll(dir: string, message: string): void {
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=eval",
      "-c",
      "user.email=eval@localhost",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      message,
    ],
    { cwd: dir, stdio: "ignore" },
  );
}

export function initGitWorkspace(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  gitCommitAll(dir, "initial");
}

function parseRuntime(
  raw: unknown,
  fail: (reason: string) => never,
): EvalRuntimeDeclaration | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("runtime must be an object");
  }
  const rt = raw as Record<string, unknown>;
  const decl: EvalRuntimeDeclaration = {};
  if (rt.mode !== undefined) {
    if (rt.mode !== "plan" && rt.mode !== "yolo") {
      fail(`runtime mode must be "plan" or "yolo"`);
    }
    decl.mode = rt.mode;
  }
  if (rt.approvals !== undefined) {
    const ap = rt.approvals as Record<string, unknown>;
    if (!ap || typeof ap !== "object" || Array.isArray(ap)) {
      fail("runtime approvals must be an object");
    }
    if (ap.mode !== "ask" && ap.mode !== "trusted" && ap.mode !== "deny") {
      fail(`runtime approvals mode must be "ask", "trusted", or "deny"`);
    }
    if (
      ap.decision !== undefined &&
      ap.decision !== "approve" &&
      ap.decision !== "deny" &&
      ap.decision !== "trust-session"
    ) {
      fail(`runtime approvals decision is invalid`);
    }
    decl.approvals = {
      mode: ap.mode,
      decision: ap.decision as "approve" | "deny" | "trust-session" | undefined,
    };
  }
  if (rt.persona !== undefined) {
    const pe = rt.persona as Record<string, unknown>;
    if (!pe || typeof pe !== "object" || Array.isArray(pe)) {
      fail("runtime persona must be an object");
    }
    if (typeof pe.name !== "string" || typeof pe.body !== "string") {
      fail("runtime persona requires string name and body");
    }
    let permissions:
      Record<string, Record<string, PermissionDecision>> | undefined;
    if (pe.permissions !== undefined) {
      if (
        !pe.permissions ||
        typeof pe.permissions !== "object" ||
        Array.isArray(pe.permissions)
      ) {
        fail("runtime persona permissions must be an object");
      }
      permissions = {};
      for (const [tool, rules] of Object.entries(
        pe.permissions as Record<string, unknown>,
      )) {
        if (!rules || typeof rules !== "object" || Array.isArray(rules)) {
          fail(`runtime persona permissions for "${tool}" must be an object`);
        }
        const parsed: Record<string, PermissionDecision> = {};
        for (const [pattern, decision] of Object.entries(
          rules as Record<string, unknown>,
        )) {
          if (
            decision !== "allow" &&
            decision !== "ask" &&
            decision !== "deny"
          ) {
            fail(
              `runtime persona permission "${tool}" "${pattern}" must be "allow", "ask", or "deny"`,
            );
          }
          parsed[pattern] = decision;
        }
        permissions[tool] = parsed;
      }
    }
    decl.persona = {
      name: pe.name,
      body: pe.body,
      permissions,
      temperature:
        typeof pe.temperature === "number" ? pe.temperature : undefined,
    };
  }
  if (rt.compaction !== undefined) {
    const co = rt.compaction as Record<string, unknown>;
    if (!co || typeof co !== "object" || Array.isArray(co)) {
      fail("runtime compaction must be an object");
    }
    if (
      co.strategy !== undefined &&
      co.strategy !== "auto" &&
      co.strategy !== "summary" &&
      co.strategy !== "native"
    ) {
      fail(`runtime compaction strategy is invalid`);
    }
    if (co.keepTokens !== undefined && typeof co.keepTokens !== "number") {
      fail("runtime compaction keepTokens must be a number");
    }
    decl.compaction = {
      strategy: co.strategy as "auto" | "summary" | "native" | undefined,
      keepTokens: co.keepTokens as number | undefined,
      buffer: co.buffer as string | number | null | undefined,
    };
  }
  return decl;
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
    initGit?: unknown;
    conversation?: unknown;
    tags?: unknown;
    runtime?: unknown;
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
  let conversation: string[] | undefined;
  if (manifest.conversation !== undefined) {
    if (
      !Array.isArray(manifest.conversation) ||
      manifest.conversation.length === 0 ||
      manifest.conversation.some((t) => typeof t !== "string")
    ) {
      fail("conversation must be a non-empty array of strings");
    }
    conversation = manifest.conversation as string[];
  }
  const runtime = parseRuntime(manifest.runtime, fail);
  if (manifest.initGit !== undefined && typeof manifest.initGit !== "boolean") {
    fail("initGit must be a boolean");
  }
  return {
    suite,
    graders,
    ...optional,
    ...(runtime ? { runtime } : {}),
    ...(manifest.initGit ? { initGit: true } : {}),
    ...(conversation ? { conversation } : {}),
  };
}
