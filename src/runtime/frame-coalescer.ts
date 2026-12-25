export const FRAME_MS = 16;

/**
 * Coalesces many updates into at most one timer-driven flush per frame.
 * A replaced callback keeps the pending timer, so bursts collapse to the
 * latest state without extra renders.
 */
export class FrameCoalescer {
  private timer: NodeJS.Timeout | undefined;
  private pending: (() => void) | undefined;

  constructor(private readonly delayMs = FRAME_MS) {}

  get hasPending(): boolean {
    return this.pending !== undefined;
  }

  schedule(callback: () => void): void {
    this.pending = callback;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, this.delayMs);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const callback = this.pending;
    this.pending = undefined;
    callback?.();
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
  }
}
