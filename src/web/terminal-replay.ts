const GROUND = 0;
const ESC = 1;
const ESC_INTERMEDIATE = 2;
const CSI = 3;
const OSC = 4;
const OSC_ESC = 5;
const STRING = 6;
const STRING_ESC = 7;

export class TerminalReplayBuffer {
  private text = "";
  private safeOffsets: number[] = [0];
  private state = GROUND;
  private didTruncate = false;

  constructor(private readonly maxChars: number) {}

  get length(): number {
    return this.text.length;
  }

  get content(): string {
    return this.text;
  }

  get truncated(): boolean {
    return this.didTruncate;
  }

  append(data: string): void {
    const base = this.text.length;
    if (this.state === GROUND && this.safeOffsets.at(-1) !== base) {
      this.safeOffsets.push(base);
    }
    let lastMark = 0;
    for (let i = 0; i < data.length; i += 1) {
      if (this.state === GROUND && i - lastMark >= 4096) {
        this.safeOffsets.push(base + i);
        lastMark = i;
      }
      const c = data.charCodeAt(i);
      let ended = false;
      switch (this.state) {
        case GROUND:
          if (c === 0x1b) this.state = ESC;
          break;
        case ESC:
          if (c === 0x5b) this.state = CSI;
          else if (c === 0x5d) this.state = OSC;
          else if (c === 0x50 || c === 0x58 || c === 0x5e || c === 0x5f) {
            this.state = STRING;
          } else if (c === 0x1b) this.state = ESC;
          else if (c >= 0x20 && c <= 0x2f) this.state = ESC_INTERMEDIATE;
          else if (c >= 0x30 && c <= 0x7e) {
            this.state = GROUND;
            ended = true;
          }
          break;
        case ESC_INTERMEDIATE:
          if (c === 0x1b) this.state = ESC;
          else if (c >= 0x30 && c <= 0x7e) {
            this.state = GROUND;
            ended = true;
          }
          break;
        case CSI:
          if (c === 0x1b) this.state = ESC;
          else if (c >= 0x40 && c <= 0x7e) {
            this.state = GROUND;
            ended = true;
          }
          break;
        case OSC:
          if (c === 0x07) {
            this.state = GROUND;
            ended = true;
          } else if (c === 0x1b) this.state = OSC_ESC;
          break;
        case OSC_ESC:
          if (c === 0x5c) {
            this.state = GROUND;
            ended = true;
          } else if (c !== 0x1b) this.state = OSC;
          break;
        case STRING:
          if (c === 0x1b) this.state = STRING_ESC;
          break;
        case STRING_ESC:
          if (c === 0x5c) {
            this.state = GROUND;
            ended = true;
          } else if (c !== 0x1b) this.state = STRING;
          break;
      }
      if (ended) {
        this.safeOffsets.push(base + i + 1);
        lastMark = i + 1;
      }
    }
    this.text += data;
    this.trim();
  }

  private trim(): void {
    if (this.text.length <= this.maxChars) return;
    const minCut = this.text.length - this.maxChars;
    let cut = 0;
    for (const offset of this.safeOffsets) {
      if (offset >= minCut) {
        cut = offset;
        break;
      }
      cut = offset;
    }
    if (cut <= 0) {
      if (this.text.length > this.maxChars * 2) {
        this.text = "";
        this.safeOffsets = [0];
        this.state = GROUND;
        this.didTruncate = true;
      }
      return;
    }
    this.didTruncate = true;
    this.text = this.text.slice(cut);
    this.safeOffsets = this.safeOffsets
      .filter((offset) => offset >= cut)
      .map((offset) => offset - cut);
  }
}
