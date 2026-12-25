import { FRAME_MS, FrameCoalescer } from "../runtime/frame-coalescer.js";

/**
 * Coalesces streamed text deltas and render requests into one flush per frame.
 * A burst keeps exact token order and delivers all buffered text on the next
 * frame or on an explicit flush.
 */
export class StreamCoalescer {
  private readonly frame: FrameCoalescer;
  private pending = "";

  constructor(
    private readonly onFlush: (text: string) => void,
    delayMs = FRAME_MS,
  ) {
    this.frame = new FrameCoalescer(delayMs);
  }

  get hasPending(): boolean {
    return this.frame.hasPending;
  }

  schedule(): void {
    if (this.frame.hasPending) return;
    this.frame.schedule(() => this.flush());
  }

  append(delta: string): void {
    if (!delta) return;
    this.pending += delta;
    this.schedule();
  }

  flush(): void {
    this.frame.clear();
    const text = this.pending;
    this.pending = "";
    this.onFlush(text);
  }
}
