import { formatToolInventory, type ToolInventory } from "./inventory.js";
import type { ToolDisabledState } from "./user-disabled.js";

export type ToolControlOutcome =
  { ok: true; message: string } | { ok: false; error: string };

export interface ToolControlOptions {
  state: ToolDisabledState;
  /** Current inventory reflecting the state above. */
  inventory: () => ToolInventory;
  /** Called after every successful state change (e.g. refresh the runtime tool set). */
  onChange: () => void;
  /** Persist the sorted disabled list; supplied only when persistence is opted in. */
  persist?: (names: string[]) => void;
}

/**
 * Shared mutation surface for the /tools text command, the TUI picker, and the
 * Web UI. Validation, confirmation text, and optional persistence live here so
 * every surface behaves identically.
 */
export class ToolControl {
  private readonly state: ToolDisabledState;
  private readonly inventory: () => ToolInventory;
  private readonly onChange: () => void;
  private readonly persist?: (names: string[]) => void;

  constructor(options: ToolControlOptions) {
    this.state = options.state;
    this.inventory = options.inventory;
    this.onChange = options.onChange;
    this.persist = options.persist;
  }

  list(query = ""): string {
    return formatToolInventory(this.inventory(), query);
  }

  private find(
    name: string,
  ): { ok: true; state: "on" | "off" } | { ok: false; error: string } {
    const entry = this.inventory().entries.find((item) => item.name === name);
    if (!entry) return { ok: false, error: `unknown tool: ${name}` };
    if (entry.state === "locked") {
      return {
        ok: false,
        error: `tool ${name} is locked: ${entry.reason ?? "unavailable"}`,
      };
    }
    return { ok: true, state: entry.state };
  }

  setEnabled(name: string, enabled: boolean): ToolControlOutcome {
    const target = this.find(name);
    if (!target.ok) return target;
    const before = this.state.list();
    if (enabled) this.state.enable(name);
    else this.state.disable(name);
    try {
      this.persist?.(this.state.list());
    } catch (error) {
      this.state.set(before);
      throw error;
    }
    this.onChange();
    return {
      ok: true,
      message: `${name}: ${enabled ? "on" : "off"} (applies from next turn)`,
    };
  }

  toggle(name: string): ToolControlOutcome {
    const target = this.find(name);
    if (!target.ok) return target;
    return this.setEnabled(name, target.state !== "on");
  }

  reset(): ToolControlOutcome {
    const before = this.state.list();
    if (before.length === 0) {
      this.persist?.([]);
      return { ok: true, message: "no tools are disabled" };
    }
    this.state.reset();
    try {
      this.persist?.(this.state.list());
    } catch (error) {
      this.state.set(before);
      throw error;
    }
    this.onChange();
    return { ok: true, message: "tools reset: all tools enabled" };
  }
}
