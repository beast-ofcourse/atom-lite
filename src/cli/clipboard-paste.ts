import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getNativeClipboard } from "@earendil-works/pi-tui";
import {
  copyAttachmentFile,
  isPngBytes,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  saveAttachmentBytes,
  validateAttachmentPath,
} from "../sessions/attachments.js";

export const CLIPBOARD_UNAVAILABLE = "clipboard unavailable";
export const CLIPBOARD_EMPTY = "no image or files in clipboard";
export const CLIPBOARD_NOT_PNG = "clipboard image is not a PNG image";

export interface ClipboardPort {
  getFilePaths?(): Promise<string[] | null | undefined>;
  getImage?(): Promise<Uint8Array | null | undefined>;
}

export interface CommandResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

export type CommandRunner = (
  command: string,
  args: string[],
) => Promise<CommandResult | undefined>;

export type ClipboardPayload =
  | { kind: "files"; paths: string[] }
  | { kind: "image"; bytes: Uint8Array }
  | { kind: "error"; error: string };

export function nativeClipboardPort(): ClipboardPort | undefined {
  const clipboard = getNativeClipboard();
  if (!clipboard) return undefined;
  return {
    ...(clipboard.getFilePaths
      ? { getFilePaths: () => clipboard.getFilePaths!() }
      : {}),
    getImage: () => clipboard.getImage(),
  };
}

export const defaultCommandRunner: CommandRunner = (command, args) =>
  new Promise((resolvePromise) => {
    let settled = false;
    const finish = (value: CommandResult | undefined): void => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      finish(undefined);
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timer: NodeJS.Timeout | undefined;
    const clear = (): void => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    };
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", () => {
      clear();
      finish(undefined);
    });
    child.on("close", (code) => {
      clear();
      finish({
        code,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      finish(undefined);
    }, 15000);
    timer.unref?.();
  });

function parseUriList(text: string): string[] {
  const out: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    try {
      if (line.startsWith("file://")) out.push(fileURLToPath(line));
    } catch {
      // ignore malformed URLs
    }
  }
  return out;
}

function typesInclude(types: string, mime: string): boolean {
  return types
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .includes(mime);
}

async function readWaylandClipboard(
  runCommand: CommandRunner,
): Promise<ClipboardPayload | undefined> {
  const types = await runCommand("wl-paste", ["--list-types"]);
  if (!types) return undefined;
  const listing = types.stdout.toString("utf8");
  if (typesInclude(listing, "image/png")) {
    const image = await runCommand("wl-paste", [
      "--no-newline",
      "--type",
      "image/png",
    ]);
    if (image && image.code === 0 && image.stdout.length > 0) {
      return { kind: "image", bytes: image.stdout };
    }
  }
  if (typesInclude(listing, "text/uri-list")) {
    const files = await runCommand("wl-paste", [
      "--no-newline",
      "--type",
      "text/uri-list",
    ]);
    if (files && files.code === 0) {
      const paths = parseUriList(files.stdout.toString("utf8"));
      if (paths.length > 0) return { kind: "files", paths };
    }
  }
  return { kind: "error", error: CLIPBOARD_EMPTY };
}

async function readX11Clipboard(
  runCommand: CommandRunner,
): Promise<ClipboardPayload | undefined> {
  const targets = await runCommand("xclip", [
    "-selection",
    "clipboard",
    "-t",
    "TARGETS",
    "-o",
  ]);
  if (!targets) return undefined;
  const listing = targets.stdout.toString("utf8");
  if (typesInclude(listing, "image/png")) {
    const image = await runCommand("xclip", [
      "-selection",
      "clipboard",
      "-t",
      "image/png",
      "-o",
    ]);
    if (image && image.code === 0 && image.stdout.length > 0) {
      return { kind: "image", bytes: image.stdout };
    }
  }
  if (typesInclude(listing, "text/uri-list")) {
    const files = await runCommand("xclip", [
      "-selection",
      "clipboard",
      "-t",
      "text/uri-list",
      "-o",
    ]);
    if (files && files.code === 0) {
      const paths = parseUriList(files.stdout.toString("utf8"));
      if (paths.length > 0) return { kind: "files", paths };
    }
  }
  return { kind: "error", error: CLIPBOARD_EMPTY };
}

export interface ReadClipboardOptions {
  clipboard?: ClipboardPort;
  runCommand?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export async function readClipboard(
  options: ReadClipboardOptions = {},
): Promise<ClipboardPayload> {
  const clipboard =
    options.clipboard === undefined ? nativeClipboardPort() : options.clipboard;
  const runCommand = options.runCommand ?? defaultCommandRunner;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  let anySource = false;
  if (clipboard?.getFilePaths) {
    try {
      const files = await clipboard.getFilePaths();
      if (files !== undefined) anySource = true;
      if (Array.isArray(files) && files.length > 0) {
        return { kind: "files", paths: files };
      }
    } catch {
      // try the next source
    }
  }
  if (clipboard?.getImage) {
    try {
      const image = await clipboard.getImage();
      if (image !== undefined) anySource = true;
      if (image && image.length > 0) {
        return { kind: "image", bytes: image };
      }
    } catch {
      // try the next source
    }
  }

  if (platform === "linux") {
    if (env.WAYLAND_DISPLAY) {
      const payload = await readWaylandClipboard(runCommand);
      if (payload) {
        anySource = true;
        return payload;
      }
    }
    if (env.DISPLAY) {
      const payload = await readX11Clipboard(runCommand);
      if (payload) {
        anySource = true;
        return payload;
      }
    }
  }

  if (!anySource) return { kind: "error", error: CLIPBOARD_UNAVAILABLE };
  return { kind: "error", error: CLIPBOARD_EMPTY };
}

export interface ImportedAttachment {
  path: string;
  relativePath: string;
  kind: "image" | "file";
  size: number;
}

export interface ImportClipboardOptions extends ReadClipboardOptions {
  workspace: string;
  sessionId: string;
  maxCount?: number;
}

export interface ImportClipboardResult {
  attachments: ImportedAttachment[];
  errors: string[];
}

export async function importClipboardAttachments(
  options: ImportClipboardOptions,
): Promise<ImportClipboardResult> {
  const maxCount = options.maxCount ?? MAX_ATTACHMENTS_PER_MESSAGE;
  const payload = await readClipboard(options);
  if (payload.kind === "error") {
    return { attachments: [], errors: [payload.error] };
  }
  if (maxCount <= 0) {
    return {
      attachments: [],
      errors: ["attachment unavailable: at most 10 attachments per message"],
    };
  }
  if (payload.kind === "image") {
    const bytes = payload.bytes;
    if (bytes.length === 0) {
      return { attachments: [], errors: [CLIPBOARD_EMPTY] };
    }
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      return {
        attachments: [],
        errors: [
          "attachment unavailable: clipboard image is larger than 20 MB",
        ],
      };
    }
    if (!isPngBytes(bytes)) {
      return { attachments: [], errors: [CLIPBOARD_NOT_PNG] };
    }
    const saved = saveAttachmentBytes(
      options.workspace,
      options.sessionId,
      bytes,
      "clipboard.png",
    );
    return {
      attachments: [
        {
          path: saved.path,
          relativePath: saved.relativePath,
          kind: "image",
          size: saved.size,
        },
      ],
      errors: [],
    };
  }

  const attachments: ImportedAttachment[] = [];
  const errors: string[] = [];
  for (const source of payload.paths) {
    if (attachments.length >= maxCount) {
      errors.push("attachment unavailable: at most 10 attachments per message");
      break;
    }
    const absolute = resolve(options.workspace, source);
    if (!existsSync(absolute)) {
      errors.push(`attachment unavailable: ${source} does not exist`);
      continue;
    }
    const stat = statSync(absolute);
    if (!stat.isFile()) {
      errors.push(`attachment unavailable: ${source} is not a file`);
      continue;
    }
    if (stat.size <= 0) {
      errors.push(`attachment unavailable: ${source} is empty`);
      continue;
    }
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      errors.push(`attachment unavailable: ${source} is larger than 20 MB`);
      continue;
    }
    const validated = validateAttachmentPath(options.workspace, absolute);
    if (validated.ok) {
      attachments.push({
        path: validated.path,
        relativePath: validated.relativePath,
        kind: "file",
        size: validated.size,
      });
      continue;
    }
    try {
      const copied = copyAttachmentFile(
        options.workspace,
        options.sessionId,
        absolute,
      );
      attachments.push({
        path: copied.path,
        relativePath: copied.relativePath,
        kind: "file",
        size: copied.size,
      });
    } catch (err) {
      errors.push(
        `attachment unavailable: ${source}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return { attachments, errors };
}
