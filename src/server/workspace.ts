import { readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DefaultAgentRegistry, defaultAgentDirs } from "../agents/registry.js";
import { discoverPromptTemplates } from "../cli/commands.js";
import { loadConfig } from "../config/load.js";
import { defaultAgentDir, defaultUserConfigPath } from "../config/paths.js";
import type { Config } from "../config/schema.js";
import { readUserConfig } from "../config/write.js";
import { isProjectTrusted } from "../extensions/trust.js";
import { configureLsp, registerLspWorkspace } from "../lsp/index.js";
import { createLiveShellConfig } from "../security/process.js";
import {
  DefaultSkillRegistry,
  skillCacheSignature,
  type Skill,
  type SkillRegistry,
} from "../skills/registry.js";
import type {
  PromptTemplateEntry,
  WorkspaceContextLike,
  WorkspaceManagerLike,
} from "./interfaces.js";

/** Resolve a workspace path to its canonical real path when it exists. */
export function resolveWorkspaceRoot(root: string): string {
  const resolved = resolve(root || process.cwd());
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function markdownDirSignature(dirs: readonly string[]): string {
  const parts: string[] = [];
  for (const dir of dirs) {
    parts.push(`dir:${dir}`);
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    entries.sort();
    for (const entry of entries) {
      if (!entry.toLowerCase().endsWith(".md")) continue;
      const file = join(dir, entry);
      try {
        const st = statSync(file);
        if (st.isFile()) parts.push(`${file}:${st.mtimeMs}:${st.size}`);
      } catch {
        // Ignore vanished or unreadable entries.
      }
    }
  }
  return parts.join("|");
}

function configStamp(root: string): string {
  const paths = [
    defaultUserConfigPath(),
    join(root, ".atom-lite", "config.json"),
  ];
  return paths
    .map((file) => {
      try {
        const stat = statSync(file);
        return `${stat.mtimeMs}:${stat.size}`;
      } catch {
        return "-";
      }
    })
    .join("|");
}

export class WorkspaceContext implements WorkspaceContextLike {
  readonly root: string;

  private latestWarnings: string[] = [];
  private cachedSkillRegistry?: DefaultSkillRegistry;
  private cachedSkillSignature?: string;
  private cachedAgents?: {
    trusted: boolean;
    signature: string;
    registry: DefaultAgentRegistry;
  };
  private cachedTemplates?: {
    trusted: boolean;
    signature: string;
    entries: PromptTemplateEntry[];
  };

  constructor(root: string) {
    this.root = resolveWorkspaceRoot(root);
  }

  loadConfig(): { config: Config; warnings: string[] } {
    const warnings: string[] = [];
    const config = loadConfig({
      projectRoot: this.root,
      onWarning: (message) => warnings.push(message),
    });
    config.shell = createLiveShellConfig(
      config.shell,
      () => configStamp(this.root),
      () => loadConfig({ projectRoot: this.root, onWarning: () => {} }).shell,
    );
    this.latestWarnings = [...warnings];
    return { config, warnings };
  }

  warnings(): string[] {
    return [...this.latestWarnings];
  }

  trusted(): boolean {
    if (isProjectTrusted(this.root)) return true;
    const raw = readUserConfig();
    const extensions =
      raw.extensions && typeof raw.extensions === "object"
        ? (raw.extensions as { trustedProjects?: unknown })
        : undefined;
    if (!Array.isArray(extensions?.trustedProjects)) return false;
    return extensions.trustedProjects.some(
      (entry) =>
        typeof entry === "string" && resolveWorkspaceRoot(entry) === this.root,
    );
  }

  agents(): DefaultAgentRegistry {
    const projectTrusted = this.trusted();
    const dirs = defaultAgentDirs(this.root);
    const signature = markdownDirSignature([
      dirs.bundled,
      dirs.global,
      dirs.opencode,
      dirs.project,
    ]);
    if (
      !this.cachedAgents ||
      this.cachedAgents.trusted !== projectTrusted ||
      this.cachedAgents.signature !== signature
    ) {
      this.cachedAgents = {
        trusted: projectTrusted,
        signature,
        registry: new DefaultAgentRegistry(this.root, { projectTrusted }),
      };
    }
    return this.cachedAgents.registry;
  }

  skillRegistry(): SkillRegistry {
    const signature = skillCacheSignature(this.root);
    if (!this.cachedSkillRegistry || this.cachedSkillSignature !== signature) {
      this.cachedSkillRegistry = new DefaultSkillRegistry(this.root);
      this.cachedSkillSignature = signature;
    }
    return this.cachedSkillRegistry;
  }

  skills(): Skill[] {
    return this.skillRegistry().list();
  }

  promptTemplates(): PromptTemplateEntry[] {
    const projectTrusted = this.trusted();
    const userDir = join(defaultAgentDir(), "prompts");
    const projectDirs = [
      join(this.root, ".atom-lite", "prompts"),
      join(this.root, ".pi", "prompts"),
    ];
    const signature = markdownDirSignature([userDir, ...projectDirs]);
    if (
      !this.cachedTemplates ||
      this.cachedTemplates.trusted !== projectTrusted ||
      this.cachedTemplates.signature !== signature
    ) {
      const discovered = discoverPromptTemplates(
        userDir,
        projectDirs,
        projectTrusted,
      );
      this.cachedTemplates = {
        trusted: projectTrusted,
        signature,
        entries: discovered.map((entry) => ({
          name: entry.name,
          description: entry.description,
          content: entry.content,
          source: entry.source,
        })),
      };
    }
    return [...this.cachedTemplates.entries];
  }

  ensureLsp(config: Config): void {
    configureLsp(config, this.root);
    registerLspWorkspace(this.root, config);
  }

  invalidateCaches(): void {
    this.latestWarnings = [];
    this.cachedSkillRegistry = undefined;
    this.cachedSkillSignature = undefined;
    this.cachedAgents = undefined;
    this.cachedTemplates = undefined;
  }
}

export class WorkspaceManager implements WorkspaceManagerLike {
  private readonly contexts = new Map<string, WorkspaceContext>();

  get(root: string): WorkspaceContext {
    const resolved = resolveWorkspaceRoot(root);
    let ctx = this.contexts.get(resolved);
    if (!ctx) {
      ctx = new WorkspaceContext(resolved);
      this.contexts.set(resolved, ctx);
    }
    registerLspWorkspace(resolved);
    return ctx;
  }

  invalidate(root?: string): void {
    if (root !== undefined) {
      const resolved = resolveWorkspaceRoot(root);
      this.contexts.get(resolved)?.invalidateCaches();
      const rawResolved = resolve(root);
      if (rawResolved !== resolved) {
        this.contexts.get(rawResolved)?.invalidateCaches();
      }
      return;
    }
    for (const ctx of this.contexts.values()) {
      ctx.invalidateCaches();
    }
  }

  allRoots(): string[] {
    return [...this.contexts.keys()];
  }
}
