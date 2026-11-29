export function classifyTerminalError(message) {
  const text = typeof message === "string" ? message : "";
  const value = text.toLowerCase();
  if (!value.trim()) return "empty";
  if (value.includes("read-only") || value.includes("viewer")) {
    return "read-only";
  }
  if (value.includes("plan")) return "plan";
  if (value.includes("permission")) return "permission";
  if (value.includes("approval")) return "approval";
  if (value.includes("unknown terminal session")) return "unknown-session";
  if (value.includes("stale")) return "stale";
  if (value.includes("already connected")) return "already-connected";
  if (value.includes("already exists")) return "already-exists";
  if (value.includes("output limit")) return "cap";
  if (value.includes("binary input")) return "binary-input";
  return "refusal";
}
