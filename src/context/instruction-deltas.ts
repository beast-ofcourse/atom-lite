import { renderInstructionSource } from "./instructions.js";

const CONTEXT_LINES = 3;
const MAX_LCS_CELLS = 4_000_000;

type DiffOpKind = "equal" | "delete" | "insert";

interface DiffOp {
  kind: DiffOpKind;
  line: string;
}

export interface InstructionDiff {
  added: Array<{ key: string; content: string }>;
  changed: Array<{ key: string; previous: string; current: string }>;
  removed: Array<{ key: string }>;
}

export function diffInstructionSources(
  previous: ReadonlyMap<string, string>,
  current: ReadonlyMap<string, string>,
): InstructionDiff {
  const added: InstructionDiff["added"] = [];
  const changed: InstructionDiff["changed"] = [];
  const removed: InstructionDiff["removed"] = [];

  for (const [key, content] of current) {
    if (content === "") continue;
    const before = previous.get(key);
    if (before === undefined || before === "") {
      added.push({ key, content });
      continue;
    }
    if (before !== content) {
      changed.push({ key, previous: before, current: content });
    }
  }

  for (const [key, content] of previous) {
    if (content === "") continue;
    const after = current.get(key);
    if (after === undefined || after === "") {
      removed.push({ key });
    }
  }

  return { added, changed, removed };
}

function splitLines(content: string): string[] {
  if (content === "") return [];
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function diffLines(previousLines: string[], currentLines: string[]): DiffOp[] {
  const previousCount = previousLines.length;
  const currentCount = currentLines.length;
  const width = currentCount + 1;
  const lcs = new Uint32Array((previousCount + 1) * width);

  for (let i = 1; i <= previousCount; i++) {
    for (let j = 1; j <= currentCount; j++) {
      lcs[i * width + j] =
        previousLines[i - 1] === currentLines[j - 1]
          ? lcs[(i - 1) * width + (j - 1)] + 1
          : Math.max(lcs[(i - 1) * width + j], lcs[i * width + (j - 1)]);
    }
  }

  const ops: DiffOp[] = [];
  let i = previousCount;
  let j = currentCount;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && previousLines[i - 1] === currentLines[j - 1]) {
      ops.push({ kind: "equal", line: previousLines[i - 1] });
      i--;
      j--;
    } else if (
      j > 0 &&
      (i === 0 || lcs[i * width + (j - 1)] >= lcs[(i - 1) * width + j])
    ) {
      ops.push({ kind: "insert", line: currentLines[j - 1] });
      j--;
    } else {
      ops.push({ kind: "delete", line: previousLines[i - 1] });
      i--;
    }
  }
  ops.reverse();
  return ops;
}

function unifiedDiff(previous: string, current: string): string {
  const previousLines = splitLines(previous);
  const currentLines = splitLines(current);
  const minLength = Math.min(previousLines.length, currentLines.length);
  let prefix = 0;
  while (prefix < minLength && previousLines[prefix] === currentLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLength - prefix &&
    previousLines[previousLines.length - 1 - suffix] ===
      currentLines[currentLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const previousMiddle = previousLines.slice(
    prefix,
    previousLines.length - suffix,
  );
  const currentMiddle = currentLines.slice(
    prefix,
    currentLines.length - suffix,
  );
  if (previousMiddle.length === 0 && currentMiddle.length === 0) return "";
  if (
    (previousMiddle.length + 1) * (currentMiddle.length + 1) >
    MAX_LCS_CELLS
  ) {
    return "";
  }

  const middleOps = diffLines(previousMiddle, currentMiddle);
  const shownPrefix = Math.min(prefix, CONTEXT_LINES);
  const shownSuffix = Math.min(suffix, CONTEXT_LINES);
  const firstLine = prefix - shownPrefix + 1;
  const suffixStart = previousLines.length - suffix;
  const ops: DiffOp[] = [
    ...previousLines
      .slice(prefix - shownPrefix, prefix)
      .map((line): DiffOp => ({ kind: "equal", line })),
    ...middleOps,
    ...previousLines
      .slice(suffixStart, suffixStart + shownSuffix)
      .map((line): DiffOp => ({ kind: "equal", line })),
  ];
  const previousStarts: number[] = [];
  const currentStarts: number[] = [];
  let previousLine = firstLine;
  let currentLine = firstLine;

  for (const op of ops) {
    previousStarts.push(previousLine);
    currentStarts.push(currentLine);
    if (op.kind !== "insert") previousLine++;
    if (op.kind !== "delete") currentLine++;
  }

  const changeIndexes: number[] = [];
  for (let index = 0; index < ops.length; index++) {
    if (ops[index].kind !== "equal") changeIndexes.push(index);
  }
  if (changeIndexes.length === 0) return "";

  const groups: Array<{ first: number; last: number }> = [];
  for (const index of changeIndexes) {
    const group = groups.at(-1);
    if (group && index - group.last - 1 <= CONTEXT_LINES * 2) {
      group.last = index;
    } else {
      groups.push({ first: index, last: index });
    }
  }

  const lines: string[] = [];
  for (const group of groups) {
    const start = Math.max(0, group.first - CONTEXT_LINES);
    const end = Math.min(ops.length - 1, group.last + CONTEXT_LINES);
    let previousCount = 0;
    let currentCount = 0;
    for (let index = start; index <= end; index++) {
      if (ops[index].kind !== "insert") previousCount++;
      if (ops[index].kind !== "delete") currentCount++;
    }

    let previousStart = previousStarts[start];
    let currentStart = currentStarts[start];
    if (previousCount === 0) previousStart--;
    if (currentCount === 0) currentStart--;
    lines.push(
      `@@ -${previousStart},${previousCount} +${currentStart},${currentCount} @@`,
    );
    for (let index = start; index <= end; index++) {
      const op = ops[index];
      const prefix =
        op.kind === "equal" ? " " : op.kind === "delete" ? "-" : "+";
      lines.push(`${prefix}${op.line}`);
    }
  }
  return lines.join("\n");
}

export function renderInstructionUpdate(
  diff: InstructionDiff,
): string | undefined {
  const parts: string[] = [];

  for (const entry of diff.added) {
    parts.push(renderInstructionSource(entry.key, entry.content));
  }

  for (const entry of diff.changed) {
    const replacement = `The instructions changed:\n${renderInstructionSource(
      entry.key,
      entry.current,
    )}`;
    const diffBody = unifiedDiff(entry.previous, entry.current);
    const diffText =
      diffBody === ""
        ? undefined
        : `The instructions from ${entry.key} changed. Here's the diff:\n\`\`\`diff\n${diffBody}\n\`\`\``;
    parts.push(
      diffText !== undefined && diffText.length < replacement.length
        ? diffText
        : replacement,
    );
  }

  for (const entry of diff.removed) {
    parts.push(`The instructions from ${entry.key} no longer apply.`);
  }

  return parts.length === 0 ? undefined : parts.join("\n\n");
}
