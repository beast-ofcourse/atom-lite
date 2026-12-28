import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type {
  AutocompleteItem,
  AutocompleteProvider,
  AutocompleteSuggestions,
} from "@earendil-works/pi-tui";

const IGNORED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
]);
const MAX_ENTRIES = 5000;
const MAX_DEPTH = 8;
const MAX_RESULTS = 20;

function extractAtPrefix(text: string): string | null {
  let inQuotes = false;
  let quoteStart = -1;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '"') {
      inQuotes = !inQuotes;
      if (inQuotes) quoteStart = index;
    }
  }
  if (inQuotes && quoteStart > 0 && text[quoteStart - 1] === "@") {
    return text.slice(quoteStart - 1);
  }
  let delimiter = -1;
  for (let index = 0; index < text.length; index += 1) {
    if (/[\s"'=]/.test(text[index])) delimiter = index;
  }
  const token = text.slice(delimiter + 1);
  return token.startsWith("@") ? token : null;
}

function parseAtPrefix(prefix: string): { query: string; quoted: boolean } {
  if (prefix.startsWith('@"')) return { query: prefix.slice(2), quoted: true };
  return { query: prefix.slice(1), quoted: false };
}

function toDisplayPath(value: string): string {
  return value.split(sep).join("/");
}

function quoteCompletionPath(path: string): string {
  return /\s/.test(path) ? `"${path}"` : path;
}

function completionValue(path: string): string {
  const withShellGuard = path.startsWith("!") ? `./${path}` : path;
  return `@${quoteCompletionPath(withShellGuard)}`;
}

interface WorkspaceEntry {
  path: string;
  type: "dir" | "file";
}

function walkWorkspace(basePath: string): WorkspaceEntry[] {
  const entries: WorkspaceEntry[] = [];
  const queue: Array<{ dir: string; depth: number }> = [
    { dir: basePath, depth: 0 },
  ];
  let visited = 0;
  while (queue.length > 0 && visited < MAX_ENTRIES) {
    const current = queue.shift()!;
    if (current.depth >= MAX_DEPTH) continue;
    let children;
    try {
      children = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      if (visited >= MAX_ENTRIES) break;
      if (child.isSymbolicLink()) continue;
      const full = join(current.dir, child.name);
      const rel = toDisplayPath(relative(basePath, full));
      if (child.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(child.name)) continue;
        visited += 1;
        entries.push({ path: rel, type: "dir" });
        queue.push({ dir: full, depth: current.depth + 1 });
      } else if (child.isFile()) {
        visited += 1;
        entries.push({ path: rel, type: "file" });
      }
    }
  }
  return entries;
}

export function fallbackAtSuggestions(
  basePath: string,
  prefix: string,
): AutocompleteSuggestions | null {
  const { query } = parseAtPrefix(prefix);
  const needle = query.toLowerCase();
  const entries = walkWorkspace(basePath);
  const matches = entries
    .filter((entry) => entry.path.toLowerCase().includes(needle))
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.path.localeCompare(b.path);
    })
    .slice(0, MAX_RESULTS);
  if (matches.length === 0) return null;
  const items: AutocompleteItem[] = matches.map((entry) => {
    const label =
      entry.type === "dir"
        ? `${entry.path.split("/").pop() ?? entry.path}/`
        : (entry.path.split("/").pop() ?? entry.path);
    const value =
      entry.type === "dir"
        ? completionValue(`${entry.path}/`)
        : completionValue(entry.path);
    return {
      value,
      label,
      description: entry.type === "dir" ? `${entry.path}/` : entry.path,
      trigger: "@",
    };
  });
  return { items, prefix };
}

export interface AtAutocompleteOptions {
  basePath: string;
  delegate: AutocompleteProvider;
  fdPath: string | null;
  onFileSelected?: (path: string, insertedText: string) => void;
}

export class AtAutocompleteProvider implements AutocompleteProvider {
  private readonly basePath: string;
  private readonly delegate: AutocompleteProvider;
  private readonly fdPath: string | null;
  private readonly onFileSelected?: (
    path: string,
    insertedText: string,
  ) => void;

  constructor(options: AtAutocompleteOptions) {
    this.basePath = options.basePath;
    this.delegate = options.delegate;
    this.fdPath = options.fdPath;
    this.onFileSelected = options.onFileSelected;
  }

  getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    if (!this.fdPath) {
      const line = lines[cursorLine] ?? "";
      const prefix = extractAtPrefix(line.slice(0, cursorCol));
      if (prefix !== null) {
        return Promise.resolve(fallbackAtSuggestions(this.basePath, prefix));
      }
    }
    return this.delegate.getSuggestions(lines, cursorLine, cursorCol, options);
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): {
    lines: string[];
    cursorLine: number;
    cursorCol: number;
  } {
    const result = this.delegate.applyCompletion(
      lines,
      cursorLine,
      cursorCol,
      item,
      prefix,
    );
    if (
      this.onFileSelected &&
      item.trigger === "@" &&
      item.value.startsWith("@") &&
      !item.label.endsWith("/")
    ) {
      let inserted = item.value.slice(1);
      if (inserted.startsWith('"') && inserted.endsWith('"')) {
        inserted = inserted.slice(1, -1);
      }
      this.onFileSelected(inserted, item.value.slice(1));
    }
    return result;
  }

  shouldTriggerFileCompletion?(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ): boolean {
    return this.delegate.shouldTriggerFileCompletion
      ? this.delegate.shouldTriggerFileCompletion(lines, cursorLine, cursorCol)
      : true;
  }
}
