import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import {
  readdir as readdirAsync,
  readFile as readFileAsync,
  stat as statAsync,
} from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

export interface Skill {
  name: string;
  description: string;
  path: string;
  scope: "global" | "project";
}

export interface SkillRegistry {
  list(): Skill[];
  load(name: string): string | undefined;
}

function skillSearchDirs(
  workspace: string,
): Array<{ dir: string; scope: "global" | "project" }> {
  const bundledDir = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "skills",
  );
  return [
    { dir: bundledDir, scope: "global" },
    { dir: join(homedir(), ".agents", "skills"), scope: "global" },
    { dir: join(workspace, ".agents", "skills"), scope: "project" },
  ];
}

/**
 * Signature of every skill file (path, mtime, size). ContextManager caches the
 * parsed registry and only rescans when this changes, so a modified SKILL.md
 * invalidates the cache while normal turns stay allocation-light.
 */
export function skillCacheSignature(workspace: string): string {
  const parts: string[] = [];
  for (const { dir } of skillSearchDirs(workspace)) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    entries.sort();
    for (const e of entries) {
      const file = join(dir, e, "SKILL.md");
      try {
        const st = statSync(file);
        parts.push(`${file}:${st.mtimeMs}:${st.size}`);
      } catch {
        // Not a skill directory.
      }
    }
  }
  return parts.join("|");
}

export async function skillCacheSignatureAsync(
  workspace: string,
): Promise<string> {
  const perDir = await Promise.all(
    skillSearchDirs(workspace).map(async ({ dir }) => {
      let entries: string[];
      try {
        entries = await readdirAsync(dir);
      } catch {
        return [];
      }
      entries.sort();
      const stats = await Promise.all(
        entries.map((e) =>
          statAsync(join(dir, e, "SKILL.md")).catch(() => null),
        ),
      );
      return stats.flatMap((st, i) =>
        st
          ? [`${join(dir, entries[i], "SKILL.md")}:${st.mtimeMs}:${st.size}`]
          : [],
      );
    }),
  );
  return perDir.flat().join("|");
}

/** Directory stamp of the skill roots; changes when a skill dir is added or removed. */
export async function skillDirStampAsync(workspace: string): Promise<string> {
  const dirs = skillSearchDirs(workspace);
  const stamps = await Promise.all(
    dirs.map((d) =>
      statAsync(d.dir)
        .then((st) => `${d.dir}:${st.mtimeMs}:${st.size}`)
        .catch(() => `${d.dir}:-`),
    ),
  );
  return stamps.join("|");
}

function parseFrontmatter(text: string): {
  name?: string;
  description?: string;
} {
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return {};
  const out: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

function skillFromText(
  skillFile: string,
  scope: "global" | "project",
  text: string,
): Skill | null {
  const fm = parseFrontmatter(text);
  if (!fm.name) return null;
  return {
    name: fm.name,
    description: fm.description ?? "",
    path: skillFile,
    scope,
  };
}

function scanDir(dir: string, scope: "global" | "project"): Skill[] {
  const out: Skill[] = [];
  if (!existsSync(dir)) return out;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const e of entries) {
    const skillDir = join(dir, e);
    let st;
    try {
      st = statSync(skillDir);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    const skillFile = join(skillDir, "SKILL.md");
    if (!existsSync(skillFile)) continue;
    let text = "";
    try {
      text = readFileSync(skillFile, "utf8");
    } catch {
      continue;
    }
    const skill = skillFromText(skillFile, scope, text);
    if (skill) out.push(skill);
  }
  return out;
}

async function scanDirAsync(
  dir: string,
  scope: "global" | "project",
): Promise<Skill[]> {
  let entries: string[];
  try {
    entries = await readdirAsync(dir);
  } catch {
    return [];
  }
  const skills = await Promise.all(
    entries.map(async (e) => {
      const skillDir = join(dir, e);
      let st;
      try {
        st = await statAsync(skillDir);
      } catch {
        return null;
      }
      if (!st.isDirectory()) return null;
      const skillFile = join(skillDir, "SKILL.md");
      let text: string;
      try {
        text = await readFileAsync(skillFile, "utf8");
      } catch {
        return null;
      }
      return skillFromText(skillFile, scope, text);
    }),
  );
  return skills.filter((s): s is Skill => s !== null);
}

function mergeSkills(
  bundled: Skill[],
  global: Skill[],
  project: Skill[],
): Skill[] {
  // project overrides global on name collision
  const map = new Map<string, Skill>();
  for (const s of bundled) map.set(s.name, s);
  for (const s of global) map.set(s.name, s);
  for (const s of project) map.set(s.name, s);
  return [...map.values()];
}

export class DefaultSkillRegistry implements SkillRegistry {
  private skills: Skill[];

  constructor(workspace: string, skills?: Skill[]) {
    this.skills =
      skills ??
      (() => {
        const dirs = skillSearchDirs(workspace);
        return mergeSkills(
          scanDir(dirs[0].dir, dirs[0].scope),
          scanDir(dirs[1].dir, dirs[1].scope),
          scanDir(dirs[2].dir, dirs[2].scope),
        );
      })();
  }

  static async createAsync(workspace: string): Promise<DefaultSkillRegistry> {
    const dirs = skillSearchDirs(workspace);
    const [bundled, global, project] = await Promise.all([
      scanDirAsync(dirs[0].dir, dirs[0].scope),
      scanDirAsync(dirs[1].dir, dirs[1].scope),
      scanDirAsync(dirs[2].dir, dirs[2].scope),
    ]);
    return new DefaultSkillRegistry(
      workspace,
      mergeSkills(bundled, global, project),
    );
  }

  list(): Skill[] {
    return this.skills;
  }

  load(name: string): string | undefined {
    const s = this.skills.find((x) => x.name === name);
    if (!s) return undefined;
    try {
      return readFileSync(s.path, "utf8");
    } catch {
      return undefined;
    }
  }

  indexText(): string {
    if (this.skills.length === 0) return "";
    const lines = this.skills.map(
      (s) => `- ${s.name}: ${s.description} (${s.path})`,
    );
    return `Available skills:\n${lines.join("\n")}\n\nRead a skill's SKILL.md with the read tool when relevant.`;
  }
}
