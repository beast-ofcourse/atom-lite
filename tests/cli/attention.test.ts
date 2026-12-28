import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  buildAudioCommand,
  buildNotification,
  CHIME_SAMPLE_RATE,
  clampVolume,
  createAttention,
  createFocusDecoder,
  decideAlert,
  extractFocusSequences,
  FAILED_NOTIFICATION_BODY,
  FOCUS_IN_SEQUENCE,
  FOCUS_OUT_SEQUENCE,
  FOCUS_REPORTING_DISABLE,
  FOCUS_REPORTING_ENABLE,
  formatNotificationOsc,
  generateChimeWav,
  MAX_NOTIFICATION_BODY_LENGTH,
  MAX_NOTIFICATION_TITLE_LENGTH,
  playChime,
  sanitizeNotificationText,
  selectAudioPlayer,
  shouldAlert,
  usesOsc9,
} from "../../dist/cli/attention.js";

test("focus state starts unknown and follows focus reports", () => {
  const decoder = createFocusDecoder();
  assert.equal(decoder.state, "unknown");
  assert.deepEqual(decoder.feed(FOCUS_IN_SEQUENCE), {
    state: "focused",
    remaining: "",
  });
  assert.deepEqual(decoder.feed(FOCUS_OUT_SEQUENCE), {
    state: "blurred",
    remaining: "",
  });
});

test("focus decoder tolerates split chunks and keeps other input", () => {
  const decoder = createFocusDecoder();
  assert.deepEqual(decoder.feed("he"), { state: "unknown", remaining: "he" });
  assert.deepEqual(decoder.feed("\x1b"), {
    state: "unknown",
    remaining: "",
  });
  assert.deepEqual(decoder.feed("["), { state: "unknown", remaining: "" });
  assert.deepEqual(decoder.feed("Ollo"), {
    state: "blurred",
    remaining: "llo",
  });

  assert.deepEqual(decoder.feed("a\x1b[I"), {
    state: "focused",
    remaining: "a",
  });
  assert.deepEqual(decoder.feed("\x1b[A"), {
    state: "focused",
    remaining: "\x1b[A",
  });
  assert.deepEqual(decoder.feed("\x1ba"), {
    state: "focused",
    remaining: "\x1ba",
  });
});

test("focus decoder flushes an incomplete prefix without changing state", () => {
  const decoder = createFocusDecoder("blurred");
  decoder.feed("\x1b[");
  assert.equal(decoder.flush(), "\x1b[");
  assert.equal(decoder.state, "blurred");
});

test("extractFocusSequences removes only focus reports", () => {
  assert.deepEqual(extractFocusSequences("\x1b[Iabc\x1b[O"), {
    state: "blurred",
    remaining: "abc",
  });
  assert.deepEqual(extractFocusSequences("plain"), {
    state: undefined,
    remaining: "plain",
  });
  assert.deepEqual(extractFocusSequences("\x1b[A"), {
    state: undefined,
    remaining: "\x1b[A",
  });
});

test("alerts fire only while blurred, enabled, and not cancelled or shutting down", () => {
  for (const focus of ["unknown", "focused", "blurred"] as const) {
    for (const cancelled of [false, true]) {
      const input = {
        focus,
        notifications: true,
        sound: true,
        cancelled,
      };
      const expected = focus === "blurred" && !cancelled;
      assert.deepEqual(
        decideAlert(input),
        { notification: expected, sound: expected },
        `focus=${focus} cancelled=${cancelled}`,
      );
      assert.equal(shouldAlert(input), expected);
    }
  }
  assert.deepEqual(
    decideAlert({
      focus: "blurred",
      notifications: true,
      sound: false,
    }),
    { notification: true, sound: false },
  );
  assert.deepEqual(
    decideAlert({
      focus: "blurred",
      notifications: false,
      sound: true,
    }),
    { notification: false, sound: true },
  );
  assert.deepEqual(
    decideAlert({
      focus: "blurred",
      notifications: true,
      sound: true,
      shuttingDown: true,
    }),
    { notification: false, sound: false },
  );
  assert.deepEqual(
    decideAlert({
      focus: "unknown",
      notifications: false,
      sound: false,
    }),
    { notification: false, sound: false },
  );
});

test("notification text strips ANSI, controls, and line breaks and is capped", () => {
  const dirty = "\x1b[31mred\x1b[0m\x07\n\tnext\x1b]0;title\x07";
  assert.equal(sanitizeNotificationText(dirty, 100), "red next");
  assert.equal(sanitizeNotificationText("a".repeat(200), 80).length, 80);

  const fallback = buildNotification({});
  assert.deepEqual(fallback, {
    title: "Atom-lite",
    body: "Turn complete",
  });
  assert.equal(buildNotification({ title: "   " }).title, "Atom-lite");
  assert.equal(buildNotification({ title: "(untitled)" }).title, "Atom-lite");

  const long = buildNotification({
    title: "\x1b[31m" + "x".repeat(200) + "\x1b[0m",
    failed: true,
  });
  assert.equal(long.title.length, MAX_NOTIFICATION_TITLE_LENGTH);
  assert.equal(long.title.includes("\x1b"), false);
  assert.equal(long.body, FAILED_NOTIFICATION_BODY);
  assert.ok(long.body.length <= MAX_NOTIFICATION_BODY_LENGTH);
});

test("OSC 777 is primary and OSC 9 is used for Apple Terminal and iTerm2", () => {
  assert.equal(usesOsc9({}), false);
  assert.equal(usesOsc9({ TERM_PROGRAM: "Apple_Terminal" }), true);
  assert.equal(usesOsc9({ TERM_PROGRAM: "iTerm.app" }), true);
  assert.equal(usesOsc9({ LC_TERMINAL: "iTerm2" }), true);

  const seq777 = formatNotificationOsc("Chat", "Turn complete", {
    TERM_PROGRAM: "kitty",
  });
  assert.equal(seq777, "\x1b]777;notify;Chat;Turn complete\x07");

  const seqApple = formatNotificationOsc("Chat", "Turn complete", {
    TERM_PROGRAM: "Apple_Terminal",
  });
  assert.equal(seqApple, "\x1b]9;Chat: Turn complete\x07");

  const seqIterm = formatNotificationOsc("Chat", "Turn failed", {
    TERM_PROGRAM: "iTerm.app",
  });
  assert.equal(seqIterm, "\x1b]9;Chat: Turn failed\x07");

  for (const sequence of [seq777, seqApple, seqIterm]) {
    assert.equal(sequence.endsWith("\x07"), true);
    assert.equal(sequence.includes("\x1b[I"), false);
    assert.equal(
      (sequence.match(/\x1b\]/g) ?? []).length,
      1,
      "only one OSC sequence per notification",
    );
  }

  const sanitized = formatNotificationOsc(
    "\x1b[31mEvil\x1b[0m\nTitle",
    "Turn complete",
    {},
  );
  assert.equal(sanitized, "\x1b]777;notify;Evil Title;Turn complete\x07");
});

test("volume clamps to 0..1", () => {
  assert.equal(clampVolume(-1), 0);
  assert.equal(clampVolume(0), 0);
  assert.equal(clampVolume(0.5), 0.5);
  assert.equal(clampVolume(2), 1);
  assert.equal(clampVolume(Number.NaN), 0.5);
  assert.equal(clampVolume(Number.POSITIVE_INFINITY), 0.5);
});

test("chime is a valid PCM WAV whose amplitude follows volume", () => {
  const wav = generateChimeWav(1);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.toString("ascii", 12, 16), "fmt ");
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), CHIME_SAMPLE_RATE);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  assert.equal(
    wav.readUInt32LE(4),
    wav.length - 8,
    "RIFF chunk size matches payload",
  );
  assert.equal(wav.readUInt32LE(40), wav.length - 44);

  const peak = (buffer: Buffer): number => {
    let max = 0;
    for (let offset = 44; offset < buffer.length; offset += 2) {
      max = Math.max(max, Math.abs(buffer.readInt16LE(offset)));
    }
    return max;
  };
  const full = peak(generateChimeWav(1));
  const half = peak(generateChimeWav(0.5));
  const quarter = peak(generateChimeWav(0.25));
  assert.ok(full > 0);
  assert.ok(Math.abs(half / full - 0.5) < 0.01);
  assert.ok(Math.abs(quarter / full - 0.25) < 0.01);
  assert.equal(peak(generateChimeWav(0)), 0);

  const zeroCrossings = (
    buffer: Buffer,
    start: number,
    end: number,
  ): number => {
    let count = 0;
    let previous = 0;
    for (let offset = 44 + start * 2; offset < 44 + end * 2; offset += 2) {
      const sample = buffer.readInt16LE(offset);
      if (previous < 0 && sample >= 0) count += 1;
      previous = sample;
    }
    return count;
  };
  const firstToneSamples = Math.round(CHIME_SAMPLE_RATE * 0.14);
  const totalSamples = (wav.length - 44) / 2;
  const firstCrossings = zeroCrossings(wav, 0, firstToneSamples);
  const secondCrossings = zeroCrossings(wav, firstToneSamples, totalSamples);
  assert.ok(firstCrossings > 80 && firstCrossings < 160);
  assert.ok(secondCrossings > 180 && secondCrossings < 290);
});

test("native audio player selection follows platform and availability", () => {
  assert.equal(
    selectAudioPlayer("linux", (command) => command === "paplay"),
    "paplay",
  );
  assert.equal(
    selectAudioPlayer("linux", (command) => command === "aplay"),
    "aplay",
  );
  assert.equal(
    selectAudioPlayer("linux", () => false),
    undefined,
  );
  assert.equal(
    selectAudioPlayer("darwin", (command) => command === "afplay"),
    "afplay",
  );
  assert.equal(
    selectAudioPlayer("win32", (command) => command === "pwsh.exe"),
    "pwsh.exe",
  );
  assert.equal(
    selectAudioPlayer("win32", (command) => command === "powershell.exe"),
    "powershell.exe",
  );

  assert.deepEqual(buildAudioCommand("linux", "paplay", "/tmp/a.wav"), {
    command: "paplay",
    args: ["/tmp/a.wav"],
  });
  assert.deepEqual(buildAudioCommand("darwin", "afplay", "/tmp/a.wav"), {
    command: "afplay",
    args: ["/tmp/a.wav"],
  });
  const windows = buildAudioCommand("win32", "powershell.exe", "/tmp/a'b.wav");
  assert.equal(windows.command, "powershell.exe");
  assert.ok(windows.args.includes("-NoProfile"));
  assert.ok(windows.args[windows.args.length - 1].includes("SoundPlayer"));
  assert.ok(windows.args[windows.args.length - 1].includes("a''b.wav"));
});

test("playChime falls back to terminal bell when no player is available", () => {
  const bells: number[] = [];
  const result = playChime({
    volume: 0.5,
    platform: "linux",
    available: () => false,
    bell: () => bells.push(1),
    spawnProcess: () => {
      throw new Error("must not spawn without a player");
    },
  });
  assert.deepEqual(result, { usedBell: true });
  assert.equal(bells.length, 1);
});

test("playChime spawns detached, ignores errors, and unrefs", () => {
  const writes: Array<{ path: string; data: Buffer }> = [];
  const spawnCalls: Array<{
    command: string;
    args: string[];
    options: unknown;
  }> = [];
  const child = new EventEmitter() as EventEmitter & {
    unref: () => void;
  };
  let unrefs = 0;
  child.unref = () => {
    unrefs += 1;
  };
  const result = playChime({
    volume: 0.5,
    platform: "linux",
    available: (command) => command === "aplay",
    tempDir: "/tmp",
    writeFile: (path, data) => writes.push({ path, data }),
    unlinkFile: () => {},
    spawnProcess: ((command: string, args: string[], options: unknown) => {
      spawnCalls.push({ command, args, options });
      return child;
    }) as any,
  });
  assert.equal(result.player, "aplay");
  assert.equal(result.usedBell, false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].data.toString("ascii", 0, 4), "RIFF");
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, "aplay");
  assert.deepEqual(spawnCalls[0].args, [writes[0].path]);
  assert.deepEqual(spawnCalls[0].options, {
    stdio: "ignore",
    detached: true,
  });
  assert.equal(unrefs, 1);
  assert.doesNotThrow(() => child.emit("error", new Error("missing device")));

  const bells: number[] = [];
  const failed = playChime({
    volume: 0.5,
    platform: "linux",
    available: () => true,
    tempDir: "/tmp",
    writeFile: () => {},
    unlinkFile: () => {},
    bell: () => bells.push(1),
    spawnProcess: (() => {
      throw new Error("spawn failed");
    }) as any,
  });
  assert.deepEqual(failed, { usedBell: true });
  assert.equal(bells.length, 1);
});

test("attention controller gates notifications and sound on focus and cancellation", () => {
  const writes: string[] = [];
  const sounds: number[] = [];
  const attention = createAttention({
    notifications: true,
    sound: true,
    volume: 0.5,
    write: (data) => writes.push(data),
    env: {},
    platform: "linux",
    playSound: (input) => sounds.push(input.volume),
  });

  assert.equal(attention.focusState, "unknown");
  attention.notifyTurnComplete({ title: "Chat" });
  assert.deepEqual(writes, []);
  assert.deepEqual(sounds, []);

  // Non-focus input is returned unchanged while focus reports update state.
  assert.deepEqual(attention.handleInput("hello"), {
    consumed: false,
    remaining: "hello",
  });
  assert.deepEqual(attention.handleInput(FOCUS_IN_SEQUENCE), {
    consumed: true,
    remaining: "",
  });
  attention.notifyTurnComplete({ title: "Chat" });
  assert.deepEqual(writes, []);
  assert.deepEqual(sounds, []);

  assert.deepEqual(attention.handleInput(FOCUS_OUT_SEQUENCE), {
    consumed: true,
    remaining: "",
  });
  attention.notifyTurnComplete({ title: "Chat", cancelled: true });
  assert.deepEqual(writes, []);
  assert.deepEqual(sounds, []);

  const decision = attention.notifyTurnComplete({ title: "Chat" });
  assert.deepEqual(decision, { notification: true, sound: true });
  assert.deepEqual(writes, ["\x1b]777;notify;Chat;Turn complete\x07"]);
  assert.deepEqual(sounds, [0.5]);

  attention.setActive(false);
  attention.notifyTurnComplete({ title: "Chat" });
  assert.equal(writes.length, 1);
  assert.equal(sounds.length, 1);

  attention.setActive(true);
  attention.notifyTurnComplete({ title: "Chat", failed: true });
  assert.equal(writes[1], "\x1b]777;notify;Chat;Turn failed\x07");
  assert.equal(sounds.length, 2);
});

test("attention controller decodes raw stdin chunks split across focus reports", () => {
  const writes: string[] = [];
  const attention = createAttention({
    notifications: true,
    sound: false,
    volume: 0.5,
    write: (data) => writes.push(data),
    env: {},
    platform: "linux",
  });
  attention.handleRawInput("\x1b");
  attention.handleRawInput("[");
  assert.equal(attention.focusState, "unknown");
  const result = attention.handleRawInput("O");
  assert.deepEqual(result, { state: "blurred", remaining: "" });
  assert.equal(attention.focusState, "blurred");
  attention.notifyTurnComplete({ title: "Chat" });
  assert.deepEqual(writes, ["\x1b]777;notify;Chat;Turn complete\x07"]);
});

test("attention controller enables and disables focus reporting independently of mouse", () => {
  const writes: string[] = [];
  const attention = createAttention({
    notifications: false,
    sound: false,
    volume: 0.5,
    write: (data) => writes.push(data),
    env: {},
    platform: "linux",
  });
  attention.enable();
  attention.disable();
  assert.deepEqual(writes, [FOCUS_REPORTING_ENABLE, FOCUS_REPORTING_DISABLE]);
  assert.equal(FOCUS_REPORTING_ENABLE, "\x1b[?1004h");
  assert.equal(FOCUS_REPORTING_DISABLE, "\x1b[?1004l");
});
