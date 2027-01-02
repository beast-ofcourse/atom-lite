import {
  readFileSync,
  existsSync,
  statSync,
  realpathSync,
  globSync,
} from "node:fs";
import {
  readFile as readFileAsync,
  realpath as realpathAsync,
  stat as statAsync,
} from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

export const INSTRUCTION_NAMES = ["AGENTS.md", "CLAUDE.md", "MEMORY.md"];

export type InstructionSourceKind =
  | "user-agent"
  | "user-memory"
  | "workspace"
  | "discovered"
  | "configured"
  | "configured-url";

export interface InstructionSource {
  key: string;
  content: string;
  kind: InstructionSourceKind;
}

export interface ConfiguredInstructions {
  paths: string[];
  urls: string[];
}

function isInstructionUrl(pattern: string): boolean {
  return pattern.startsWith("http://") || pattern.startsWith("https://");
}

export function renderInstructionSource(key: string, content: string): string {
  return `Instructions from: ${key}\n${content}`;
}

export function configuredInstructionUrls(
  patterns: readonly string[],
): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const pattern of patterns) {
    if (!isInstructionUrl(pattern) || seen.has(pattern)) continue;
    seen.add(pattern);
    urls.push(pattern);
  }
  return urls;
}

export function defaultWarning(message: string): void {
  try {
    process.stderr.write(`atom-lite: ${message}\n`);
  } catch {
    // Diagnostics must never break startup.
  }
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function expandHome(pattern: string, userDir: string): string {
  if (pattern === "~") return userDir;
  if (pattern.startsWith("~/")) return join(userDir, pattern.slice(2));
  return pattern;
}

function realpathOrResolved(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

async function realpathOrResolvedAsync(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpathAsync(absolute);
  } catch {
    return absolute;
  }
}

function matchingFiles(pattern: string): string[] {
  return globSync(pattern)
    .map((match) => resolve(match))
    .filter((match) => {
      try {
        return statSync(match).isFile();
      } catch {
        return false;
      }
    })
    .sort();
}

function isGlobPattern(pattern: string): boolean {
  return /[*?[\]{}]/.test(pattern);
}

function findProjectRoot(workspace: string): string {
  const start = resolve(workspace);
  let cursor = start;
  for (;;) {
    if (
      existsSync(join(cursor, ".git")) ||
      existsSync(join(cursor, ".atom-lite"))
    ) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return start;
    cursor = parent;
  }
}

function searchDirectories(workspace: string): string[] {
  const start = resolve(workspace);
  const root = findProjectRoot(start);
  const dirs: string[] = [];
  let cursor = start;
  for (;;) {
    dirs.push(cursor);
    if (cursor === root) break;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return dirs;
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

export function resolveConfiguredInstructionPatterns(
  patterns: readonly string[],
  workspace: string,
  userDir: string = homedir(),
  onWarning: (message: string) => void = defaultWarning,
  projectPatterns: readonly string[] = [],
): ConfiguredInstructions {
  const urls: string[] = [];
  const seenUrls = new Set<string>();
  const paths: string[] = [];
  const seenPaths = new Set<string>();
  const projectSet = new Set(projectPatterns);
  const workspaceRoot = resolve(workspace);
  const workspaceReal = realpathOrResolved(workspaceRoot);
  for (const pattern of patterns) {
    const projectOwned = projectSet.has(pattern);
    if (isInstructionUrl(pattern)) {
      if (projectOwned) {
        onWarning(
          `ignoring project instruction "${pattern}"; project instructions must be workspace-relative paths or globs`,
        );
        continue;
      }
      if (seenUrls.has(pattern)) continue;
      seenUrls.add(pattern);
      urls.push(pattern);
      continue;
    }
    if (
      projectOwned &&
      (pattern.startsWith("~") ||
        isAbsolute(pattern) ||
        !isInsideRoot(workspaceRoot, resolve(workspaceRoot, pattern)))
    ) {
      onWarning(
        `ignoring project instruction "${pattern}"; project instructions must be workspace-relative paths or globs`,
      );
      continue;
    }
    const expanded = expandHome(pattern, userDir);
    const searchPath = isAbsolute(expanded)
      ? [expanded]
      : (projectOwned ? [workspaceRoot] : searchDirectories(workspace)).map(
          (dir) => join(dir, expanded),
        );
    const glob = isGlobPattern(pattern);
    let matched = false;
    for (const candidate of searchPath) {
      const matches = glob
        ? matchingFiles(candidate)
        : existsSync(candidate)
          ? [candidate]
          : [];
      for (const match of matches) {
        matched = true;
        const key = realpathOrResolved(match);
        if (projectOwned && !isInsideRoot(workspaceReal, key)) {
          onWarning(
            `ignoring project instruction "${pattern}"; it resolves outside the workspace`,
          );
          continue;
        }
        if (seenPaths.has(key)) continue;
        seenPaths.add(key);
        paths.push(key);
      }
    }
    if (!matched) {
      onWarning(`instruction not found: ${pattern}`);
    }
  }
  return { paths, urls };
}

export interface CollectInstructionSourcesOptions {
  maxBytes: number;
  userInstructionsPath?: string;
  userMemoryPath?: string;
  discoveredPaths?: readonly string[];
  configuredPatterns?: readonly string[];
  configured?: ConfiguredInstructions;
  userDir?: string;
  urlContent?: ReadonlyMap<string, string>;
  previous?: ReadonlyMap<string, string>;
  onWarning?: (message: string) => void;
}

function isMemoryPath(path: string): boolean {
  return basename(path) === "MEMORY.md";
}

function sliceInstructionBytes(buf: Buffer, maxBytes: number): string {
  return buf.subarray(0, maxBytes).toString("utf8");
}

function capInstructionBytes(
  path: string,
  buf: Buffer,
  maxBytes: number,
): string {
  return isMemoryPath(path)
    ? buf.toString("utf8")
    : sliceInstructionBytes(buf, maxBytes);
}

interface InstructionCandidate {
  path: string;
  kind: InstructionSourceKind;
}

function instructionCandidates(
  workspace: string,
  options: CollectInstructionSourcesOptions,
  configured: ConfiguredInstructions,
): InstructionCandidate[] {
  const candidates: InstructionCandidate[] = [];
  if (options.userInstructionsPath) {
    candidates.push({
      path: options.userInstructionsPath,
      kind: "user-agent",
    });
  }
  if (options.userMemoryPath) {
    candidates.push({ path: options.userMemoryPath, kind: "user-memory" });
  }
  for (const name of INSTRUCTION_NAMES) {
    candidates.push({ path: join(workspace, name), kind: "workspace" });
  }
  for (const path of configured.paths) {
    candidates.push({ path, kind: "configured" });
  }
  for (const path of options.discoveredPaths ?? []) {
    candidates.push({ path, kind: "discovered" });
  }
  return candidates;
}

function readErrorSource(
  candidate: InstructionCandidate,
  key: string,
  error: unknown,
  options: CollectInstructionSourcesOptions,
  warn: (message: string) => void,
): InstructionSource | undefined {
  const code = errorCode(error);
  if (code === "ENOENT") return undefined;
  const preserved = options.previous?.get(key);
  if (preserved) {
    return { key, content: preserved, kind: candidate.kind };
  }
  warn(`instruction read failed: ${key} (${code ?? errorMessage(error)})`);
  return undefined;
}

function urlSources(
  urls: readonly string[],
  urlContent: ReadonlyMap<string, string> | undefined,
  maxBytes: number,
  seen: Set<string>,
): InstructionSource[] {
  const sources: InstructionSource[] = [];
  for (const url of urls) {
    if (seen.has(url)) continue;
    const raw = urlContent?.get(url);
    if (raw === undefined) continue;
    const content = sliceInstructionBytes(Buffer.from(raw, "utf8"), maxBytes);
    if (content.length === 0) continue;
    seen.add(url);
    sources.push({ key: url, content, kind: "configured-url" });
  }
  return sources;
}

export function collectInstructionSources(
  workspace: string,
  options: CollectInstructionSourcesOptions,
): InstructionSource[] {
  const warn = options.onWarning ?? defaultWarning;
  const configured =
    options.configured ??
    resolveConfiguredInstructionPatterns(
      options.configuredPatterns ?? [],
      workspace,
      options.userDir,
      warn,
    );
  const sources: InstructionSource[] = [];
  const seen = new Set<string>();
  for (const candidate of instructionCandidates(
    workspace,
    options,
    configured,
  )) {
    const key = realpathOrResolved(candidate.path);
    if (seen.has(key)) continue;
    seen.add(key);
    let content: string;
    try {
      content = capInstructionBytes(
        candidate.path,
        readFileSync(key),
        options.maxBytes,
      );
    } catch (error) {
      const source = readErrorSource(candidate, key, error, options, warn);
      if (source) sources.push(source);
      continue;
    }
    if (content.length === 0) continue;
    sources.push({ key, content, kind: candidate.kind });
  }
  sources.push(
    ...urlSources(configured.urls, options.urlContent, options.maxBytes, seen),
  );
  return sources;
}

export async function collectInstructionSourcesAsync(
  workspace: string,
  options: CollectInstructionSourcesOptions,
): Promise<InstructionSource[]> {
  const warn = options.onWarning ?? defaultWarning;
  const configured =
    options.configured ??
    resolveConfiguredInstructionPatterns(
      options.configuredPatterns ?? [],
      workspace,
      options.userDir,
      warn,
    );
  const sources: InstructionSource[] = [];
  const seen = new Set<string>();
  for (const candidate of instructionCandidates(
    workspace,
    options,
    configured,
  )) {
    const key = await realpathOrResolvedAsync(candidate.path);
    if (seen.has(key)) continue;
    seen.add(key);
    let content: string;
    try {
      content = capInstructionBytes(
        candidate.path,
        await readFileAsync(key),
        options.maxBytes,
      );
    } catch (error) {
      const source = readErrorSource(candidate, key, error, options, warn);
      if (source) sources.push(source);
      continue;
    }
    if (content.length === 0) continue;
    sources.push({ key, content, kind: candidate.kind });
  }
  sources.push(
    ...urlSources(configured.urls, options.urlContent, options.maxBytes, seen),
  );
  return sources;
}

const INSTRUCTION_URL_CONCURRENCY = 4;
const DEFAULT_INSTRUCTION_URL_TIMEOUT_MS = 5000;

async function fetchInstructionUrl(
  url: string,
  timeoutMs: number,
  maxBytes?: number,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${response.status}`);
    }
    if (!response.body) return "";
    const cap =
      maxBytes !== undefined && Number.isFinite(maxBytes) && maxBytes > 0
        ? maxBytes
        : undefined;
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (cap === undefined) {
          chunks.push(Buffer.from(value));
          total += value.byteLength;
          continue;
        }
        const remaining = cap - total;
        if (value.byteLength >= remaining) {
          if (remaining > 0) {
            chunks.push(Buffer.from(value.subarray(0, remaining)));
          }
          total = cap;
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(Buffer.from(value));
        total += value.byteLength;
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // The stream is already closed.
      }
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchInstructionUrls(
  urls: readonly string[],
  timeoutMs: number = DEFAULT_INSTRUCTION_URL_TIMEOUT_MS,
  previous: ReadonlyMap<string, string> = new Map(),
  onWarning: (message: string) => void = defaultWarning,
  maxBytes?: number,
): Promise<Map<string, string>> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const url of urls) {
    if (seen.has(url)) continue;
    seen.add(url);
    unique.push(url);
  }

  const results = new Array<string | undefined>(unique.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= unique.length) return;
      const url = unique[index];
      try {
        results[index] = await fetchInstructionUrl(url, timeoutMs, maxBytes);
      } catch (error) {
        const preserved = previous.get(url);
        if (preserved !== undefined) results[index] = preserved;
        onWarning(`instruction URL failed: ${url} (${errorMessage(error)})`);
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(INSTRUCTION_URL_CONCURRENCY, unique.length) },
      () => worker(),
    ),
  );

  const out = new Map<string, string>();
  unique.forEach((url, index) => {
    const content = results[index];
    if (content !== undefined) out.set(url, content);
  });
  return out;
}

/** Cheap change detector for a set of files (mtime + size). */
export function statSignature(paths: string[]): string {
  return paths
    .map((p) => {
      try {
        const st = statSync(p);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return "-";
      }
    })
    .join("|");
}

export async function statSignatureAsync(paths: string[]): Promise<string> {
  const stats = await Promise.all(
    paths.map((p) => statAsync(p).catch(() => null)),
  );
  return stats.map((st) => (st ? `${st.mtimeMs}:${st.size}` : "-")).join("|");
}

/** Find instruction files beside a read target, walking up to the workspace root exclusive. */
export function discoverInstructionPaths(
  workspace: string,
  target: string,
): string[] {
  try {
    if (!existsSync(target) || !isAbsolute(target)) return [];
    const root = realpathSync(workspace);
    const resolved = realpathSync(target);
    let cursor = statSync(resolved).isDirectory()
      ? resolved
      : dirname(resolved);
    const found: string[] = [];
    const seen = new Set<string>();
    for (;;) {
      const rel = relative(root, cursor);
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) break;
      for (const name of INSTRUCTION_NAMES) {
        const candidate = join(cursor, name);
        if (!existsSync(candidate)) continue;
        let key = candidate;
        try {
          key = realpathSync(candidate);
        } catch {
          // Keep the lexical path when the file cannot be resolved.
        }
        if (seen.has(key)) continue;
        seen.add(key);
        found.push(candidate);
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    return found;
  } catch {
    return [];
  }
}

/** Existing files among `candidates`, deduped by resolved path, order preserved. */
export function existingInstructionPaths(candidates: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    // Dedup by resolved path so the same file isn't counted twice
    // (e.g. when CLAUDE.md and AGENTS.md resolve to the same path).
    let key = candidate;
    try {
      key = realpathSync(candidate);
    } catch {
      key = candidate;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
  }
  return out;
}

export function loadProjectInstructions(
  workspace: string,
  maxBytes: number,
  userInstructionsPath?: string,
  extraPaths: string[] = [],
  userMemoryPath?: string,
): string[] {
  const candidates = [
    ...(userInstructionsPath ? [userInstructionsPath] : []),
    ...(userMemoryPath ? [userMemoryPath] : []),
    ...INSTRUCTION_NAMES.map((name) => join(workspace, name)),
    ...extraPaths,
  ];
  return existingInstructionPaths(candidates).map((p) => {
    const buf = readFileSync(p);
    return basename(p) === "MEMORY.md"
      ? buf.toString("utf8")
      : buf.subarray(0, maxBytes).toString("utf8");
  });
}

export async function loadProjectInstructionsAsync(
  workspace: string,
  maxBytes: number,
  userInstructionsPath?: string,
  extraPaths: string[] = [],
  userMemoryPath?: string,
): Promise<string[]> {
  const candidates = [
    ...(userInstructionsPath ? [userInstructionsPath] : []),
    ...(userMemoryPath ? [userMemoryPath] : []),
    ...INSTRUCTION_NAMES.map((name) => join(workspace, name)),
    ...extraPaths,
  ];
  const unique = existingInstructionPaths(candidates);
  const bufs = await Promise.all(unique.map((p) => readFileAsync(p)));
  return bufs.map((buf, i) =>
    basename(unique[i]) === "MEMORY.md"
      ? buf.toString("utf8")
      : buf.subarray(0, maxBytes).toString("utf8"),
  );
}
