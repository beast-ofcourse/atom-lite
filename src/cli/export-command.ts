import { existsSync, writeFileSync } from "node:fs";
import { JsonlSessionStore } from "../sessions/store.js";
import { sessionTitleFromEvents } from "../sessions/search.js";
import { isTranscriptFormat, renderTranscript } from "../sessions/export.js";

const EXPORT_USAGE =
  "usage: atom-lite export [session-id] [--format md|json|html] [--out path] [--force] [--no-redact]";

export interface ParsedExportArgs {
  sessionId?: string;
  format: string;
  out?: string;
  force: boolean;
  redact: boolean;
  help: boolean;
}

export function parseExportArgs(
  args: string[],
): { ok: true; value: ParsedExportArgs } | { ok: false; error: string } {
  const parsed: ParsedExportArgs = {
    format: "md",
    force: false,
    redact: true,
    help: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--format") {
      const value = args[++index];
      if (value === undefined) {
        return { ok: false, error: "export: --format needs a value" };
      }
      parsed.format = value;
    } else if (arg.startsWith("--format=")) {
      parsed.format = arg.slice("--format=".length);
    } else if (arg === "--out") {
      const value = args[++index];
      if (value === undefined) {
        return { ok: false, error: "export: --out needs a value" };
      }
      parsed.out = value;
    } else if (arg.startsWith("--out=")) {
      parsed.out = arg.slice("--out=".length);
    } else if (arg === "--force") {
      parsed.force = true;
    } else if (arg === "--no-redact") {
      parsed.redact = false;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg.startsWith("--")) {
      process.stderr.write(`atom-lite: ignoring unknown option ${arg}\n`);
    } else if (parsed.sessionId === undefined) {
      parsed.sessionId = arg;
    } else {
      return { ok: false, error: `export: unexpected argument ${arg}` };
    }
  }
  return { ok: true, value: parsed };
}

export async function runExportCommand(args: string[]): Promise<number> {
  const parsed = parseExportArgs(args);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const options = parsed.value;
  if (options.help) {
    process.stdout.write(`${EXPORT_USAGE}\n`);
    return 0;
  }
  if (!isTranscriptFormat(options.format)) {
    process.stderr.write(
      `unsupported export format: ${options.format} (use md, json, or html)\n`,
    );
    return 1;
  }
  const format = options.format;
  const store = new JsonlSessionStore();
  let session;
  try {
    session = options.sessionId
      ? store.resume(options.sessionId)
      : store.resumeLatest(process.cwd());
  } catch (err) {
    process.stderr.write(
      `export failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }
  if (!session) {
    process.stderr.write(
      options.sessionId
        ? `session not found: ${options.sessionId}\n`
        : `session not found: no sessions in this workspace\n`,
    );
    return 1;
  }
  try {
    const outPath = options.out ?? `${session.id}.${format}`;
    if (existsSync(outPath) && !options.force) {
      process.stderr.write(
        `export refused: ${outPath} already exists (use --force)\n`,
      );
      return 1;
    }
    if (!options.redact) {
      process.stderr.write(
        "warning: redaction disabled; secrets may be written to disk\n",
      );
    }
    const content = renderTranscript(
      {
        id: session.id,
        title: sessionTitleFromEvents(session.events),
        workspace: session.workspace,
        provider: session.provider,
        messages: session.messages,
        events: session.events,
      },
      { format, redact: options.redact },
    );
    writeFileSync(outPath, content, "utf8");
    process.stdout.write(`exported session to ${outPath}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(
      `export failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  } finally {
    session.releaseLock?.();
  }
}
