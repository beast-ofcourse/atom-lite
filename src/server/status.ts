import type { ServerStatusKind } from "../service/protocol.js";
import type { ServerStatusLike } from "./interfaces.js";

/**
 * Finite state machine tracking the daemon server lifecycle.
 *
 * Transitions:
 * - starting -> ready | failed | stopping
 * - ready    -> stopping | failed
 * - stopping -> stopping (idempotent; cannot transition back to ready or failed)
 * - failed   -> failed (sticky; preserves the first failure reason)
 */
export class ServerStatus implements ServerStatusLike {
  private state: ServerStatusKind = "starting";
  private reason: string | undefined;

  current(): ServerStatusKind {
    return this.state;
  }

  ready(): void {
    if (this.state === "starting") {
      this.state = "ready";
    }
  }

  fail(reason?: string): void {
    if (this.state === "failed" || this.state === "stopping") {
      return;
    }
    this.state = "failed";
    if (reason !== undefined) {
      this.reason = reason;
    }
  }

  beginStopping(): void {
    if (this.state === "starting" || this.state === "ready") {
      this.state = "stopping";
    }
  }

  failureReason(): string | undefined {
    return this.reason;
  }
}
