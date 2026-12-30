import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, join, relative, resolve } from "node:path";
import { isWithinWorkspace } from "../security/paths.js";

export const ATTACHED_LOCAL_FILES_HEADER = "[Attached local files]";
export const ATTACHMENT_SUFFIX = `\n\n${ATTACHED_LOCAL_FILES_HEADER}\n`;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;

export const PNG_MAGIC = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export function formatAttachmentSuffix(paths: readonly string[]): string {
  if (paths.length === 0) return "";
  return `${ATTACHMENT_SUFFIX}${paths.map((path) => `- ${path}`).join("\n")}`;
}

export function appendAttachmentSuffix(
  text: string,
  paths: readonly string[],
): string {
  if (paths.length === 0) return text;
  return `${text}${formatAttachmentSuffix(paths)}`;
}

export function stripAttachmentSuffix(text: string): string {
  const index = text.indexOf(ATTACHMENT_SUFFIX);
  return index >= 0 ? text.slice(0, index) : text;
}

export function attachmentDirectory(
  workspace: string,
  sessionId: string,
): string {
  return join(workspace, ".atom-lite", "attachments", sessionId);
}

export function workspaceRelativePath(
  workspace: string,
  target: string,
): string {
  const rel = relative(resolve(workspace), resolve(target));
  return rel || ".";
}

export function formatMentionToken(path: string): string {
  return /\s/.test(path) ? `@"${path}"` : `@${path}`;
}

export function isPngBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= PNG_MAGIC.length &&
    PNG_MAGIC.every((byte, index) => bytes[index] === byte)
  );
}

export type AttachmentValidation =
  | {
      ok: true;
      path: string;
      relativePath: string;
      size: number;
    }
  | { ok: false; error: string };

export function validateAttachmentPath(
  workspace: string,
  inputPath: string,
): AttachmentValidation {
  const display = inputPath;
  const resolved = resolve(workspace, inputPath);
  if (!isWithinWorkspace(workspace, inputPath)) {
    return {
      ok: false,
      error: `attachment unavailable: ${display} is outside the workspace`,
    };
  }
  if (!existsSync(resolved)) {
    return {
      ok: false,
      error: `attachment unavailable: ${display} does not exist`,
    };
  }
  let target: string;
  let stat;
  try {
    target = realpathSync(resolved);
    stat = statSync(target);
  } catch {
    return {
      ok: false,
      error: `attachment unavailable: ${display} does not exist`,
    };
  }
  if (!isWithinWorkspace(workspace, target)) {
    return {
      ok: false,
      error: `attachment unavailable: ${display} is outside the workspace`,
    };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      error: `attachment unavailable: ${display} is not a file`,
    };
  }
  if (stat.size === 0) {
    return {
      ok: false,
      error: `attachment unavailable: ${display} is empty`,
    };
  }
  if (stat.size > MAX_ATTACHMENT_BYTES) {
    return {
      ok: false,
      error: `attachment unavailable: ${display} is larger than 20 MB`,
    };
  }
  return {
    ok: true,
    path: target,
    relativePath: workspaceRelativePath(workspace, target),
    size: stat.size,
  };
}

function sanitizeAttachmentName(name: string): string {
  const safe = basename(name)
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .slice(0, 100);
  return safe && safe !== "." && safe !== ".." ? safe : "attachment";
}

export function saveAttachmentBytes(
  workspace: string,
  sessionId: string,
  bytes: Uint8Array,
  name: string,
): { path: string; relativePath: string; size: number } {
  const dir = attachmentDirectory(workspace, sessionId);
  mkdirSync(dir, { recursive: true });
  const target = join(
    dir,
    `${Date.now()}-${randomBytes(8).toString("hex")}-${sanitizeAttachmentName(name)}`,
  );
  writeFileSync(target, bytes);
  return {
    path: target,
    relativePath: workspaceRelativePath(workspace, target),
    size: bytes.length,
  };
}

export function copyAttachmentFile(
  workspace: string,
  sessionId: string,
  sourcePath: string,
): { path: string; relativePath: string; size: number } {
  const bytes = readFileSync(sourcePath);
  return saveAttachmentBytes(workspace, sessionId, bytes, basename(sourcePath));
}
