import { stopRemoteCatalogRefresh } from "../providers/remote-catalog.js";

/**
 * A headless run has finished. Session events are written synchronously, but
 * the models.dev refresh keeps a pooled HTTP connection open, so the process
 * would sit idle for several seconds after its last output. Exit once stdout
 * and stderr are drained instead of waiting for that socket.
 */
export async function exitHeadless(): Promise<void> {
  stopRemoteCatalogRefresh();
  await Promise.all([drain(process.stdout), drain(process.stderr)]);
  process.exit(process.exitCode ?? 0);
}

function drain(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (!stream.writable || stream.destroyed) {
      resolve();
      return;
    }
    stream.write("", () => resolve());
  });
}
