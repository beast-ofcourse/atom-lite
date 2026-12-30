import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import {
  readdir as readdirAsync,
  readFile as readFileAsync,
  stat as statAsync,
} from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";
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
  return [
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

function parseFrontmatter(text: string): {
  name?: string;
  description?: string;
} {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out: Record<string, string> = {};
  let key: string | undefined;
  let block: "folded" | "literal" | undefined;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (kv) {
      key = kv[1];
      const value = kv[2].trim();
      block =
        value === ">" || value === ">-" || value === ">+"
          ? "folded"
          : value === "|" || value === "|-" || value === "|+"
            ? "literal"
            : undefined;
      out[key] = block ? "" : stripQuotes(value);
      continue;
    }
    if (!key || isBlank(line)) continue;
    // Continuation lines belong to the previous key: block scalars keep
    // their own line breaks (folded joins with a space), and a plain scalar
    // joins with a space like YAML does.
    const piece = line.trim();
    if (!block && !/^\s+\S/.test(line)) continue;
    out[key] = out[key]
      ? out[key] + (block === "literal" ? "\n" : " ") + piece
      : piece;
  }
  return out;
}

function isBlank(line: string): boolean {
  return line.trim() === "";
}

/** YAML quotes are syntax, not content; keep interior quotes untouched. */
function stripQuotes(value: string): string {
  if (value.length < 2) return value;
  const first = value[0];
  if ((first === '"' || first === "'") && value.endsWith(first)) {
    return value.slice(1, -1);
  }
  return value;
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

function mergeSkills(global: Skill[], project: Skill[]): Skill[] {
  // project overrides global on name collision
  const map = new Map<string, Skill>();
  for (const s of global) map.set(s.name, s);
  for (const s of project) map.set(s.name, s);
  return [...map.values()];
}

/** Per-skill description budget in the prompt index. */
const INDEX_DESCRIPTION_BUDGET = 220;
const SENTENCE_ABBREVIATIONS = new Set([
  "e.g.",
  "i.e.",
  "etc.",
  "vs.",
  "cf.",
  "resp.",
]);

/**
 * Split at real sentence ends. A dot inside a filename (`README.md,`) or an
 * abbreviation does not end a sentence, and neither does a lowercase start.
 */
function sentences(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== "." && ch !== "!" && ch !== "?") continue;
    if (i + 1 < text.length && text[i + 1] !== " ") continue;
    const word =
      text
        .slice(start, i + 1)
        .trim()
        .split(/\s+/)
        .pop() ?? "";
    if (SENTENCE_ABBREVIATIONS.has(word.toLowerCase())) continue;
    if (/^[A-Za-z]$/.test(word.replace(/\.$/, ""))) continue;
    const after = text.slice(i + 2).trimStart();
    if (after && !/^[A-Z0-9`"'(\[]/.test(after)) continue;
    parts.push(text.slice(start, i + 1).trim());
    start = i + 1;
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts.filter(Boolean);
}

/**
 * Keep a skill's description useful for routing at a bounded size: the first
 * sentence says what it does, and the first later sentence beginning with
 * "Use" carries the trigger. The full text stays in SKILL.md.
 */
function indexDescription(description: string): string {
  const trimmed = description.trim();
  if (trimmed.length <= INDEX_DESCRIPTION_BUDGET) return trimmed;
  const parts = sentences(trimmed);
  const kept = [parts[0]];
  for (const sentence of parts.slice(1)) {
    if (!/^use\b/i.test(sentence)) continue;
    if (kept.join(" ").length + sentence.length > INDEX_DESCRIPTION_BUDGET)
      break;
    kept.push(sentence);
    break;
  }
  let text = kept.join(" ");
  if (text.length > INDEX_DESCRIPTION_BUDGET) {
    text = text.slice(0, INDEX_DESCRIPTION_BUDGET).replace(/\s+\S*$/, "") + "…";
  } else if (text.length < trimmed.length) {
    text += " …";
  }
  return text;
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
        );
      })();
  }

  static async createAsync(workspace: string): Promise<DefaultSkillRegistry> {
    const dirs = skillSearchDirs(workspace);
    const [global, project] = await Promise.all([
      scanDirAsync(dirs[0].dir, dirs[0].scope),
      scanDirAsync(dirs[1].dir, dirs[1].scope),
    ]);
    return new DefaultSkillRegistry(workspace, mergeSkills(global, project));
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

  /**
   * Compact index for the system prompt. Paths inside `base` are shown
   * workspace-relative: the read tool resolves them, and the absolute
   * directory prefix repeated on every line only costs tokens.
   */
  indexText(base?: string): string {
    if (this.skills.length === 0) return "";
    const location = (path: string): string => {
      if (!base || !isAbsolute(path)) return path;
      const rel = relative(base, path);
      return rel.startsWith("..") ? path : rel;
    };
    const lines = this.skills.map(
      (s) =>
        `- ${s.name}: ${indexDescription(s.description)} (${location(s.path)})`,
    );
    return `Available skills:\n${lines.join("\n")}\n\nRead a skill's SKILL.md with the read tool when relevant.`;
  }
}
