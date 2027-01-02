import { stopRemoteCatalogRefresh } from "../providers/remote-catalog.js";

/**
 * A headless run has finished. The models.dev refresh keeps a pooled HTTP
 * connection open, which would hold the process for several seconds after its
 * last output. Flush the session's queued writes and drain stdout/stderr, then
 * exit without waiting for that socket.
 */
export async function exitHeadless(
  flush?: () => Promise<void> | undefined,
): Promise<void> {
  stopRemoteCatalogRefresh();
  try {
    await flush?.();
  } catch (error) {
    process.exitCode = process.exitCode || 1;
    try {
      process.stderr.write(
        `atom-lite: session persist failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    } catch {
      // Diagnostics must never block exit.
    }
  }
  await Promise.all([drain(process.stdout), drain(process.stderr)]);
  process.exit(process.exitCode ?? 0);
}

function drain(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (!stream.writable || stream.destroyed) {
      resolve();
      return;
    }
    try {
      stream.write("", () => resolve());
    } catch {
      resolve();
    }
  });
}
