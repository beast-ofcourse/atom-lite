export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code ? code : undefined;
}

export function errorDetails(error: unknown): unknown {
  return error && typeof error === "object"
    ? (error as { details?: unknown }).details
    : undefined;
}
