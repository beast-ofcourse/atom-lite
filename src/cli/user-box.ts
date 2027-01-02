import type {
  Component,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/**
 * A boxed user message: a distinct background colour so user input is easy to
 * separate from tool-call panels (which use a dark-gray background).
 */
export class UserBox implements Component {
  /** Returns true when the event is handled (press claims the click gesture). */
  onMouse?: (event: TuiMouseEvent) => boolean;
  private text: string;
  private cachedWidth = -1;
  private cachedLines: string[] = [];
  constructor(text: string) {
    this.text = text;
  }
  invalidate(): void {
    this.cachedWidth = -1;
    this.cachedLines = [];
  }
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.button !== "left") return undefined;
    if (event.type === "press")
      return this.onMouse?.(event)
        ? { handled: true, capture: true }
        : undefined;
    if (event.type === "click") {
      return this.onMouse?.(event) ? { handled: true } : undefined;
    }
    return undefined;
  }
  render(width: number): string[] {
    if (this.cachedWidth === width) return this.cachedLines;
    const w = Math.max(8, Math.floor(width));
    const USER_BG = "\x1b[48;5;24m";
    const USER_FG = "\x1b[38;5;255m";
    const USER_BG_RESET = "\x1b[49m";
    const USER_FG_RESET = "\x1b[39m";
    const fill = (line: string): string => {
      const pad = Math.max(0, w - visibleWidth(line));
      return `${USER_BG}${USER_FG}${line}${" ".repeat(pad)}${USER_FG_RESET}${USER_BG_RESET}`;
    };
    const content: string[] = [];
    for (const raw of this.text.split("\n")) {
      for (const line of wrapTextWithAnsi(raw, w - 2)) {
        content.push(fill(` ${line}`));
      }
    }
    if (content.length === 0) content.push(fill(""));
    const lines = [fill(""), ...content, fill(""), ""];
    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }
}
