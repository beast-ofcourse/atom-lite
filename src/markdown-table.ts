export type MarkdownTableAlignment = "left" | "right";

export function escapeMarkdownTableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function markdownTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  alignments: readonly MarkdownTableAlignment[] = [],
): string {
  const row = (cells: readonly string[]): string =>
    `| ${cells.map(escapeMarkdownTableCell).join(" | ")} |`;
  const separator = `| ${headers
    .map((_, index) => (alignments[index] === "right" ? "---:" : "---"))
    .join(" | ")} |`;
  return [row(headers), separator, ...rows.map(row)].join("\n");
}
