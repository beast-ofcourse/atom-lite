import { createHash } from "node:crypto";
import { renderInstructionSource } from "./instructions.js";

export const INSTRUCTION_BASELINE_VERSION = 1;

export interface InstructionUpdateMeta {
  sources?: Record<string, string>;
  text?: string;
}

export interface InstructionUpdate {
  seq: number;
  hash: string;
  values: string[];
  sources?: Record<string, string>;
  text?: string;
}

/** Frozen instruction text plus chronological updates for one session epoch. */
export interface InstructionBaselineState {
  schemaVersion: number;
  baselineSeq: number;
  baseline: string[];
  baselineSources?: Record<string, string>;
  updates: InstructionUpdate[];
}

export function hashInstructions(values: string[]): string {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

export function initialBaseline(
  values: string[],
  seq = 0,
  sources?: Record<string, string>,
): InstructionBaselineState {
  return {
    schemaVersion: INSTRUCTION_BASELINE_VERSION,
    baselineSeq: seq,
    baseline: [...values],
    ...(sources === undefined ? {} : { baselineSources: { ...sources } }),
    updates: [],
  };
}

function lastHash(state: InstructionBaselineState): string {
  const last = state.updates.at(-1);
  return last ? last.hash : hashInstructions(state.baseline);
}

/** Append an update only when current text differs from the latest snapshot. */
export function recordInstructionChange(
  state: InstructionBaselineState,
  values: string[],
  seq: number,
  meta?: InstructionUpdateMeta,
): InstructionBaselineState {
  const hash = hashInstructions(values);
  if (hash === lastHash(state)) return state;
  const update: InstructionUpdate = { seq, hash, values: [...values] };
  if (meta?.sources !== undefined) update.sources = { ...meta.sources };
  if (meta?.text !== undefined) update.text = meta.text;
  return {
    schemaVersion: state.schemaVersion,
    baselineSeq: state.baselineSeq,
    baseline: [...state.baseline],
    ...(state.baselineSources === undefined
      ? {}
      : { baselineSources: { ...state.baselineSources } }),
    updates: [...state.updates, update],
  };
}

/** Start a new epoch at compaction: current text becomes the frozen baseline. */
export function foldInstructionBaseline(
  state: InstructionBaselineState,
  values: string[],
  seq: number,
  sources?: Record<string, string>,
): InstructionBaselineState {
  return {
    schemaVersion: INSTRUCTION_BASELINE_VERSION,
    baselineSeq: seq,
    baseline: [...values],
    ...(sources === undefined ? {} : { baselineSources: { ...sources } }),
    updates: [],
  };
}

/** Drop updates at or after a sequence, keeping the frozen baseline. */
export function rewindInstructionBaseline(
  state: InstructionBaselineState,
  seq: number,
): InstructionBaselineState {
  return {
    ...state,
    updates: state.updates.filter((update) => update.seq < seq),
  };
}

/** Latest keyed source map known in this state: last update's `sources`, else `baselineSources`, else undefined (legacy). */
export function latestInstructionSources(
  state: InstructionBaselineState,
): Record<string, string> | undefined {
  const sources = state.updates.at(-1)?.sources ?? state.baselineSources;
  return sources === undefined ? undefined : { ...sources };
}

/** Render the baseline followed by new text introduced by each update. */
export function renderedInstructionTexts(
  state: InstructionBaselineState,
): string[] {
  const baselineTexts =
    state.baselineSources === undefined
      ? state.baseline
      : Object.entries(state.baselineSources)
          .filter(([, content]) => content !== "")
          .map(([key, content]) => renderInstructionSource(key, content));
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of [
    ...baselineTexts,
    ...state.updates.flatMap((u) =>
      typeof u.text === "string" ? [u.text] : u.values,
    ),
  ]) {
    if (value === "" || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

/** Full current instruction texts: the latest update's values, else the rendered baseline. */
export function currentInstructionTexts(
  state: InstructionBaselineState,
): string[] {
  const latest = state.updates.at(-1);
  if (!latest) return renderedInstructionTexts(state);
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of latest.values) {
    if (value === "" || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}
