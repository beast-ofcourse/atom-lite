const TOOL_DISABLED_CODE = "TOOL_DISABLED_BY_USER";

export function toolDisabledMessage(name: string): string {
  return `${TOOL_DISABLED_CODE}: ${name} was disabled by the user via /tools; do not call it.`;
}

export function disabledToolsHint(names: Iterable<string>): string | null {
  const sorted = [...new Set(names)].sort();
  if (sorted.length === 0) return null;
  return `User-disabled tools (unavailable, do not call): ${sorted.join(", ")}.`;
}

export function enabledToolsHint(names: Iterable<string>): string | null {
  const sorted = [...new Set(names)].sort();
  if (sorted.length === 0) return null;
  return `User-enabled tools (available again): ${sorted.join(", ")}.`;
}

function normalizeToolName(name: string): string {
  return name.trim();
}

/**
 * Session-scoped set of tool names disabled by the user through /tools.
 * Every surface mutates only through this state.
 */
export class ToolDisabledState {
  private names = new Set<string>();

  constructor(initial: Iterable<string> = []) {
    this.set(initial);
  }

  set(names: Iterable<string>): void {
    this.names = new Set<string>();
    for (const name of names) this.add(name);
  }

  private add(name: string): void {
    const trimmed = normalizeToolName(name);
    if (trimmed) this.names.add(trimmed);
  }

  has(name: string): boolean {
    return this.names.has(normalizeToolName(name));
  }

  disable(name: string): void {
    this.add(name);
  }

  enable(name: string): void {
    this.names.delete(normalizeToolName(name));
  }

  toggle(name: string): boolean {
    const trimmed = normalizeToolName(name);
    if (this.names.has(trimmed)) {
      this.names.delete(trimmed);
      return false;
    }
    this.add(name);
    return true;
  }

  reset(): void {
    this.names.clear();
  }

  list(): string[] {
    return [...this.names].sort();
  }

  snapshot(): ReadonlySet<string> {
    return new Set(this.names);
  }

  get size(): number {
    return this.names.size;
  }
}
