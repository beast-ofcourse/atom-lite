import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

export type FocusState = "unknown" | "focused" | "blurred";
export type TerminalFocusState = FocusState;

export const FOCUS_IN_SEQUENCE = "\x1b[I";
export const FOCUS_OUT_SEQUENCE = "\x1b[O";
export const FOCUS_REPORTING_ENABLE = "\x1b[?1004h";
export const FOCUS_REPORTING_DISABLE = "\x1b[?1004l";
export const TERMINAL_BELL = "\x07";

export const DEFAULT_NOTIFICATION_TITLE = "Atom-lite";
export const COMPLETE_NOTIFICATION_BODY = "Turn complete";
export const FAILED_NOTIFICATION_BODY = "Turn failed";
export const MAX_NOTIFICATION_TITLE_LENGTH = 80;
export const MAX_NOTIFICATION_BODY_LENGTH = 120;

export const DEFAULT_VOLUME = 0.5;
export const MIN_VOLUME = 0;
export const MAX_VOLUME = 1;

export const CHIME_SAMPLE_RATE = 44100;
const CHIME_TONES = [
  { frequency: 880, durationSeconds: 0.14 },
  { frequency: 1320, durationSeconds: 0.18 },
] as const;
const CHIME_PEAK = 0.35;

const ANSI_OSC_PATTERN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_STRING_PATTERN = /\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)/g;
const ANSI_OTHER_PATTERN = /\x1b[@-_]/g;
const CONTROL_PATTERN = /[\x00-\x1f\x7f-\x9f]/g;

export function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) return DEFAULT_VOLUME;
  return Math.min(MAX_VOLUME, Math.max(MIN_VOLUME, volume));
}

export function focusSequenceState(sequence: string): FocusState | undefined {
  if (sequence === FOCUS_IN_SEQUENCE) return "focused";
  if (sequence === FOCUS_OUT_SEQUENCE) return "blurred";
  return undefined;
}

export interface FocusDecodeResult {
  state: FocusState;
  remaining: string;
}

export interface FocusDecoder {
  readonly state: FocusState;
  feed(chunk: string): FocusDecodeResult;
  flush(): string;
}

/**
 * Incremental focus-report decoder. Holds only a possible ESC or ESC[
 * prefix so focus reports split across stdin chunks stay intact; every other
 * character is returned in order in `remaining`.
 */
export function createFocusDecoder(
  initial: FocusState = "unknown",
): FocusDecoder {
  let state = initial;
  let pending = "";

  const processChar = (char: string): string => {
    let current: string | undefined = char;
    let output = "";
    while (current !== undefined) {
      const candidate = pending + current;
      if (candidate === FOCUS_IN_SEQUENCE) {
        state = "focused";
        pending = "";
        current = undefined;
      } else if (candidate === FOCUS_OUT_SEQUENCE) {
        state = "blurred";
        pending = "";
        current = undefined;
      } else if (candidate === "\x1b" || candidate === "\x1b[") {
        pending = candidate;
        current = undefined;
      } else if (pending.length > 0) {
        output += pending;
        pending = "";
      } else {
        output += current;
        current = undefined;
      }
    }
    return output;
  };

  return {
    get state() {
      return state;
    },
    feed(chunk: string) {
      let remaining = "";
      for (const char of chunk) remaining += processChar(char);
      return { state, remaining };
    },
    flush() {
      const output = pending;
      pending = "";
      return output;
    },
  };
}

export function extractFocusSequences(input: string): {
  state?: FocusState;
  remaining: string;
} {
  let state: FocusState | undefined;
  let remaining = "";
  for (let index = 0; index < input.length;) {
    if (
      input[index] === "\x1b" &&
      input[index + 1] === "[" &&
      (input[index + 2] === "I" || input[index + 2] === "O")
    ) {
      state = input[index + 2] === "I" ? "focused" : "blurred";
      index += 3;
      continue;
    }
    remaining += input[index];
    index += 1;
  }
  return { state, remaining };
}

export function focusReportingSequence(enabled: boolean): string {
  return enabled ? FOCUS_REPORTING_ENABLE : FOCUS_REPORTING_DISABLE;
}

export function sanitizeNotificationText(value: string, limit: number): string {
  const cleaned = value
    .replace(ANSI_OSC_PATTERN, "")
    .replace(ANSI_STRING_PATTERN, "")
    .replace(ANSI_CSI_PATTERN, "")
    .replace(ANSI_OTHER_PATTERN, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(CONTROL_PATTERN, "")
    .replace(/\s+/g, " ")
    .trim();
  const bounded = Math.max(0, Math.floor(limit));
  return cleaned.length > bounded
    ? cleaned.slice(0, bounded).trimEnd()
    : cleaned;
}

export interface NotificationContent {
  title: string;
  body: string;
}

export function buildNotification(input: {
  title?: string;
  failed?: boolean;
}): NotificationContent {
  const cleaned = sanitizeNotificationText(
    input.title ?? "",
    MAX_NOTIFICATION_TITLE_LENGTH,
  );
  const title =
    cleaned && cleaned !== "(untitled)" ? cleaned : DEFAULT_NOTIFICATION_TITLE;
  const body = sanitizeNotificationText(
    input.failed ? FAILED_NOTIFICATION_BODY : COMPLETE_NOTIFICATION_BODY,
    MAX_NOTIFICATION_BODY_LENGTH,
  );
  return { title, body };
}

export function usesOsc9(env: NodeJS.ProcessEnv = process.env): boolean {
  const program = (env.TERM_PROGRAM ?? "").toLowerCase();
  if (
    program === "apple_terminal" ||
    program === "iterm.app" ||
    program === "iterm2"
  ) {
    return true;
  }
  const lcTerminal = (env.LC_TERMINAL ?? "").toLowerCase();
  return lcTerminal === "iterm2" || lcTerminal === "apple_terminal";
}

/**
 * OSC 777 notify with BEL terminator is the primary path. Apple Terminal and
 * iTerm2 use OSC 9 instead; only one sequence is ever produced.
 */
export function formatNotificationOsc(
  title: string,
  body: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const safeTitle =
    sanitizeNotificationText(title, MAX_NOTIFICATION_TITLE_LENGTH) ||
    DEFAULT_NOTIFICATION_TITLE;
  const safeBody = sanitizeNotificationText(body, MAX_NOTIFICATION_BODY_LENGTH);
  if (usesOsc9(env)) {
    return `\x1b]9;${safeTitle}: ${safeBody}\x07`;
  }
  return `\x1b]777;notify;${safeTitle};${safeBody}\x07`;
}

export interface AlertDecisionInput {
  focus: FocusState;
  notifications: boolean;
  sound: boolean;
  cancelled?: boolean;
  shuttingDown?: boolean;
}

export interface AlertDecision {
  notification: boolean;
  sound: boolean;
}

export function decideAlert(input: AlertDecisionInput): AlertDecision {
  const suppressed =
    input.cancelled === true ||
    input.shuttingDown === true ||
    input.focus !== "blurred";
  return {
    notification: !suppressed && input.notifications,
    sound: !suppressed && input.sound,
  };
}

export function shouldAlert(input: AlertDecisionInput): boolean {
  const decision = decideAlert(input);
  return decision.notification || decision.sound;
}

export function audioPlayerCandidates(platform: NodeJS.Platform): string[] {
  if (platform === "win32") return ["powershell.exe", "pwsh.exe"];
  if (platform === "darwin") return ["afplay"];
  return ["paplay", "aplay"];
}

export function commandOnPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (!pathValue) return false;
  const extensions =
    platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
      : [""];
  const hasExtension = platform !== "win32" || /\.[a-z0-9]+$/i.test(command);
  for (const directory of pathValue.split(delimiter)) {
    if (!directory) continue;
    const names =
      platform === "win32" && !hasExtension
        ? extensions.map((extension) => command + extension)
        : [command];
    for (const name of names) {
      if (existsSync(join(directory, name))) return true;
    }
  }
  return false;
}

export function selectAudioPlayer(
  platform: NodeJS.Platform,
  available: (command: string) => boolean = (command) =>
    commandOnPath(command, process.env, platform),
): string | undefined {
  return audioPlayerCandidates(platform).find((command) => available(command));
}

export interface AudioCommand {
  command: string;
  args: string[];
}

export function buildAudioCommand(
  platform: NodeJS.Platform,
  player: string,
  filePath: string,
): AudioCommand {
  if (platform === "win32") {
    const escaped = filePath.replace(/'/g, "''");
    return {
      command: player,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(New-Object System.Media.SoundPlayer '${escaped}').PlaySync()`,
      ],
    };
  }
  return { command: player, args: [filePath] };
}

function writeWavHeader(
  buffer: Buffer,
  dataLength: number,
  sampleRate: number,
  channels: number,
  bitsPerSample: number,
): void {
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataLength, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataLength, 40);
}

/**
 * Build a short two-tone mono 16-bit PCM WAV chime in memory. The peak sample
 * amplitude scales linearly with the clamped volume.
 */
export function generateChimeWav(volume: number): Buffer {
  const clamped = Math.min(
    MAX_VOLUME,
    Math.max(MIN_VOLUME, Number.isFinite(volume) ? volume : 0),
  );
  const sampleCounts = CHIME_TONES.map((tone) =>
    Math.round(CHIME_SAMPLE_RATE * tone.durationSeconds),
  );
  const totalSamples = sampleCounts.reduce((sum, count) => sum + count, 0);
  const dataLength = totalSamples * 2;
  const buffer = Buffer.alloc(44 + dataLength);
  writeWavHeader(buffer, dataLength, CHIME_SAMPLE_RATE, 1, 16);

  let offset = 44;
  let toneIndex = 0;
  for (const tone of CHIME_TONES) {
    const count = sampleCounts[toneIndex];
    const duration = count / CHIME_SAMPLE_RATE;
    const attack = 0.005;
    const release = 0.02;
    for (let index = 0; index < count; index += 1) {
      const time = index / CHIME_SAMPLE_RATE;
      const envelope = Math.max(
        0,
        Math.min(1, time / attack, (duration - time) / release),
      );
      const sample =
        Math.sin(2 * Math.PI * tone.frequency * time) *
        CHIME_PEAK *
        clamped *
        envelope;
      const int16 = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
      buffer.writeInt16LE(int16, offset);
      offset += 2;
    }
    toneIndex += 1;
  }
  return buffer;
}

let chimeCounter = 0;

export interface PlayChimeOptions {
  volume: number;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  available?: (command: string) => boolean;
  bell?: () => void;
  spawnProcess?: (
    command: string,
    args: string[],
    options: { stdio: "ignore"; detached: true },
  ) => ChildProcess;
  writeFile?: (path: string, data: Buffer) => void;
  unlinkFile?: (path: string) => void;
  tempDir?: string;
}

export interface PlayChimeResult {
  player?: string;
  usedBell: boolean;
  filePath?: string;
}

export function playChime(options: PlayChimeOptions): PlayChimeResult {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const ring = (): void => {
    try {
      options.bell?.();
    } catch {
      // The terminal bell is best effort.
    }
  };
  const player = selectAudioPlayer(
    platform,
    options.available ?? ((command) => commandOnPath(command, env, platform)),
  );
  if (!player) {
    ring();
    return { usedBell: true };
  }

  const filePath = join(
    options.tempDir ?? tmpdir(),
    `atom-lite-attention-${process.pid}-${Date.now()}-${chimeCounter++}.wav`,
  );
  const unlink = options.unlinkFile ?? ((path: string) => unlinkSync(path));
  try {
    (options.writeFile ?? ((path, data) => writeFileSync(path, data)))(
      filePath,
      generateChimeWav(options.volume),
    );
  } catch {
    ring();
    return { usedBell: true };
  }

  const command = buildAudioCommand(platform, player, filePath);
  try {
    const child = (options.spawnProcess ?? spawn)(
      command.command,
      command.args,
      { stdio: "ignore", detached: true },
    );
    child.on?.("error", () => {
      try {
        unlink(filePath);
      } catch {
        // Best effort cleanup.
      }
      ring();
    });
    child.once?.("exit", () => {
      try {
        unlink(filePath);
      } catch {
        // Best effort cleanup.
      }
    });
    child.unref?.();
    return { player, usedBell: false, filePath };
  } catch {
    try {
      unlink(filePath);
    } catch {
      // Best effort cleanup.
    }
    ring();
    return { usedBell: true };
  }
}

export interface AttentionOptions {
  notifications: boolean;
  sound: boolean;
  volume: number;
  write: (data: string) => void;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  playSound?: (input: {
    volume: number;
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    writeBell: () => void;
  }) => void;
}

export interface TurnCompleteInput {
  title?: string;
  failed?: boolean;
  cancelled?: boolean;
}

export interface AttentionController {
  readonly focusState: FocusState;
  isActive(): boolean;
  setActive(active: boolean): void;
  handleInput(data: string): { consumed: boolean; remaining: string };
  handleRawInput(data: string): FocusDecodeResult;
  enable(): void;
  disable(): void;
  notifyTurnComplete(input?: TurnCompleteInput): AlertDecision;
}

export function createAttention(
  options: AttentionOptions,
): AttentionController {
  const focusDecoder = createFocusDecoder();
  let focus: FocusState = focusDecoder.state;
  let active = true;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const volume = clampVolume(options.volume);

  const safeWrite = (data: string): void => {
    try {
      options.write(data);
    } catch {
      // Terminal output failures must never disturb the TUI.
    }
  };

  const playSound = (): void => {
    try {
      if (options.playSound) {
        options.playSound({
          volume,
          platform,
          env,
          writeBell: () => safeWrite(TERMINAL_BELL),
        });
      } else {
        playChime({
          volume,
          platform,
          env,
          bell: () => safeWrite(TERMINAL_BELL),
        });
      }
    } catch {
      // Audio playback is best effort.
    }
  };

  return {
    get focusState() {
      return focus;
    },
    isActive() {
      return active;
    },
    setActive(next: boolean) {
      active = next;
    },
    handleInput(data: string) {
      const { state, remaining } = extractFocusSequences(data);
      if (state) focus = state;
      return {
        consumed: remaining.length === 0 && state !== undefined,
        remaining,
      };
    },
    handleRawInput(data: string) {
      const previous = focusDecoder.state;
      const result = focusDecoder.feed(data);
      if (result.state !== previous) focus = result.state;
      return result;
    },
    enable() {
      safeWrite(focusReportingSequence(true));
    },
    disable() {
      safeWrite(focusReportingSequence(false));
    },
    notifyTurnComplete(input: TurnCompleteInput = {}): AlertDecision {
      const decision = decideAlert({
        focus,
        notifications: options.notifications,
        sound: options.sound,
        cancelled: input.cancelled,
        shuttingDown: !active,
      });
      if (decision.notification) {
        const content = buildNotification({
          title: input.title,
          failed: input.failed,
        });
        safeWrite(formatNotificationOsc(content.title, content.body, env));
      }
      if (decision.sound) playSound();
      return decision;
    },
  };
}
