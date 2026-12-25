import { execFileSync } from "node:child_process";
import { cpSync, readdirSync, statSync, readFileSync } from "node:fs";
import { join, basename } from "node:path";
import { isEvalSuite, type EvalSuite } from "./types.js";
import type { SubagentIsolation } from "../runtime/subagent-contract.js";
import { SubagentsConfigSchema } from "../config/schema.js";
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

export interface EvalPersonaDeclaration {
  name: string;
  body: string;
  permissions?: Record<string, Record<string, PermissionDecision>>;
  temperature?: number;
}

export interface EvalRuntimeDeclaration {
  mode?: "plan" | "yolo";
  approvals?: {
    mode: "ask" | "trusted" | "deny";
    decision?: "approve" | "deny" | "trust-session";
  };
  persona?: EvalPersonaDeclaration;
  compaction?: {
    strategy?: "auto" | "summary" | "native";
    keepTokens?: number;
    buffer?: string | number | null;
  };
  limits?: {
    maxToolOutputBytes?: number;
    maxBashTimeMs?: number;
  };
  subagents?: {
    modelRoles?: Record<string, { provider: string; model: string }>;
    maxConcurrent?: number;
    timeoutMs?: number;
    isolation?: SubagentIsolation;
    persona?: EvalPersonaDeclaration;
  };
}

export interface TaskManifest {
  suite: EvalSuite;
  graders: GraderDeclaration[];
  /** Optional reference solution path, used when diagnosing a zero-score task. */
  referenceSolution?: string;
  /** Optional free-form labels. */
  tags?: string[];
  /** Optional runtime variation (mode, approvals, persona, compaction, subagents). */
  runtime?: EvalRuntimeDeclaration;
  /** Start the trial workspace as a git repository with an initial commit. */
  initGit?: boolean;
  /** Fail eval:validate when the pristine workspace already passes every grader. */
  requirePristineFailure?: boolean;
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

function parsePersonaDeclaration(
  raw: unknown,
  fail: (reason: string) => never,
  label: string,
): EvalPersonaDeclaration {
  const personaRaw = raw as Record<string, unknown>;
  if (
    !personaRaw ||
    typeof personaRaw !== "object" ||
    Array.isArray(personaRaw)
  ) {
    fail(`${label} must be an object`);
  }
  if (
    typeof personaRaw.name !== "string" ||
    typeof personaRaw.body !== "string"
  ) {
    fail(`${label} requires string name and body`);
  }
  let permissions:
    Record<string, Record<string, PermissionDecision>> | undefined;
  if (personaRaw.permissions !== undefined) {
    if (
      !personaRaw.permissions ||
      typeof personaRaw.permissions !== "object" ||
      Array.isArray(personaRaw.permissions)
    ) {
      fail(`${label} permissions must be an object`);
    }
    permissions = {};
    for (const [tool, rules] of Object.entries(
      personaRaw.permissions as Record<string, unknown>,
    )) {
      if (!rules || typeof rules !== "object" || Array.isArray(rules)) {
        fail(`${label} permissions for "${tool}" must be an object`);
      }
      const parsed: Record<string, PermissionDecision> = {};
      for (const [pattern, decision] of Object.entries(
        rules as Record<string, unknown>,
      )) {
        if (decision !== "allow" && decision !== "ask" && decision !== "deny") {
          fail(
            `${label} permission "${tool}" "${pattern}" must be "allow", "ask", or "deny"`,
          );
        }
        parsed[pattern] = decision;
      }
      permissions[tool] = parsed;
    }
  }
  return {
    name: personaRaw.name,
    body: personaRaw.body,
    permissions,
    temperature:
      typeof personaRaw.temperature === "number"
        ? personaRaw.temperature
        : undefined,
  };
}

function parseRuntime(
  raw: unknown,
  fail: (reason: string) => never,
): EvalRuntimeDeclaration | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("runtime must be an object");
  }
  const runtimeRaw = raw as Record<string, unknown>;
  const decl: EvalRuntimeDeclaration = {};
  if (runtimeRaw.mode !== undefined) {
    if (runtimeRaw.mode !== "plan" && runtimeRaw.mode !== "yolo") {
      fail(`runtime mode must be "plan" or "yolo"`);
    }
    decl.mode = runtimeRaw.mode;
  }
  if (runtimeRaw.approvals !== undefined) {
    const ap = runtimeRaw.approvals as Record<string, unknown>;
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
  if (runtimeRaw.persona !== undefined) {
    decl.persona = parsePersonaDeclaration(
      runtimeRaw.persona,
      fail,
      "runtime persona",
    );
  }
  if (runtimeRaw.compaction !== undefined) {
    const compactionRaw = runtimeRaw.compaction as Record<string, unknown>;
    if (
      !compactionRaw ||
      typeof compactionRaw !== "object" ||
      Array.isArray(compactionRaw)
    ) {
      fail("runtime compaction must be an object");
    }
    if (
      compactionRaw.strategy !== undefined &&
      compactionRaw.strategy !== "auto" &&
      compactionRaw.strategy !== "summary" &&
      compactionRaw.strategy !== "native"
    ) {
      fail(`runtime compaction strategy is invalid`);
    }
    if (
      compactionRaw.keepTokens !== undefined &&
      typeof compactionRaw.keepTokens !== "number"
    ) {
      fail("runtime compaction keepTokens must be a number");
    }
    if (
      compactionRaw.buffer !== undefined &&
      compactionRaw.buffer !== null &&
      typeof compactionRaw.buffer !== "string" &&
      typeof compactionRaw.buffer !== "number"
    ) {
      fail("runtime compaction buffer must be a string, number, or null");
    }
    decl.compaction = {
      strategy: compactionRaw.strategy as
        "auto" | "summary" | "native" | undefined,
      keepTokens: compactionRaw.keepTokens as number | undefined,
      buffer: compactionRaw.buffer as string | number | null | undefined,
    };
  }
  if (runtimeRaw.limits !== undefined) {
    const limitsRaw = runtimeRaw.limits as Record<string, unknown>;
    if (
      !limitsRaw ||
      typeof limitsRaw !== "object" ||
      Array.isArray(limitsRaw)
    ) {
      fail("runtime limits must be an object");
    }
    const limits: NonNullable<EvalRuntimeDeclaration["limits"]> = {};
    for (const key of ["maxToolOutputBytes", "maxBashTimeMs"] as const) {
      if (limitsRaw[key] === undefined) continue;
      if (
        typeof limitsRaw[key] !== "number" ||
        !Number.isInteger(limitsRaw[key]) ||
        (limitsRaw[key] as number) <= 0
      ) {
        fail(`runtime limits ${key} must be a positive integer`);
      }
      limits[key] = limitsRaw[key] as number;
    }
    decl.limits = limits;
  }
  if (runtimeRaw.subagents !== undefined) {
    const subagentsRaw = runtimeRaw.subagents;
    if (
      !subagentsRaw ||
      typeof subagentsRaw !== "object" ||
      Array.isArray(subagentsRaw)
    ) {
      fail("runtime subagents must be an object");
    }
    const raw = subagentsRaw as Record<string, unknown>;
    const { persona: personaRaw, ...configFields } = raw;
    const parsed = SubagentsConfigSchema.partial().safeParse(configFields);
    if (!parsed.success) {
      fail(
        `runtime subagents invalid: ${parsed.error.issues
          .map(
            (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
          )
          .join("; ")}`,
      );
    }
    const declared: NonNullable<EvalRuntimeDeclaration["subagents"]> = {};
    for (const key of Object.keys(configFields)) {
      (declared as Record<string, unknown>)[key] = (
        parsed.data as Record<string, unknown>
      )[key];
    }
    if (personaRaw !== undefined) {
      declared.persona = parsePersonaDeclaration(
        personaRaw,
        fail,
        "runtime subagents persona",
      );
    }
    decl.subagents = declared;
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
    requirePristineFailure?: unknown;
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
  if (manifest.suite !== undefined && !isEvalSuite(manifest.suite)) {
    fail(`suite must be "regression", "capability", or "subagent"`);
  }
  const suite: EvalSuite = isEvalSuite(manifest.suite)
    ? manifest.suite
    : "regression";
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
      const raw = g as Record<string, unknown>;
      const decl: GraderDeclaration = {
        name: typeof raw.name === "string" ? raw.name : "",
        type: raw.type as GraderDeclaration["type"],
      };
      for (const key of ["path", "contains", "command", "tool"] as const) {
        if (typeof raw[key] === "string") decl[key] = raw[key] as string;
      }
      if (typeof raw.max === "number") decl.max = raw.max;
      return decl;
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
  if (
    manifest.requirePristineFailure !== undefined &&
    typeof manifest.requirePristineFailure !== "boolean"
  ) {
    fail("requirePristineFailure must be a boolean");
  }
  return {
    suite,
    graders,
    ...optional,
    ...(runtime ? { runtime } : {}),
    ...(manifest.initGit ? { initGit: true } : {}),
    ...(manifest.requirePristineFailure
      ? { requirePristineFailure: true }
      : {}),
    ...(conversation ? { conversation } : {}),
  };
}
