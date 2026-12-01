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
  } catch {
    // Best-effort durability; never block exit on a flush error.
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
