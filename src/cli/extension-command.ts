import { join } from "node:path";
import { defaultAgentDir, userConfigDir } from "../config/paths.js";
import {
  findInstalled,
  installLocal,
  installedDir,
  planLocalInstall,
  readDeclarations,
  removeInstalled,
  setInstalledEnabled,
} from "../extensions/installed.js";
import { ExtensionLoader } from "../extensions/loader.js";
import { scaffoldExtension } from "../extensions/scaffold.js";
import { isProjectTrusted, trustProject } from "../extensions/trust.js";
import { dim, green, red } from "./panel.js";

interface CommandFlags {
  local: boolean;
  approve: boolean;
  noApprove: boolean;
  name?: string;
  dryRun: boolean;
  yes: boolean;
  json: boolean;
  lang?: string;
}

const HELP = [
  "atom-lite extension <install|link|new|remove|uninstall|list|enable|disable|doctor|test> [source|id] [flags]",
  "  install <source>          install a local file or directory",
  "  link <path>               symlink a local extension into the install dir",
  "  new <name> --lang ts|lua  scaffold an entrypoint, manifest and fixture",
  "  remove|uninstall <id>     remove an installed extension",
  "  list [--json]             list installed extensions",
  "  doctor [--json]           extension diagnostics",
  "  enable|disable <id>       toggle an installed extension",
  "  flags: -l/--local, --approve, --no-approve, --name ID, --dry-run, --yes, --json, --lang ts|lua",
  "atom-lite extension test <path>  run an extension fixture without a provider",
].join("\n");

function progress(message: string): void {
  process.stdout.write(dim(message) + "\n");
}

function success(message: string): void {
  process.stdout.write(green(message) + "\n");
}

function error(message: string): void {
  process.stderr.write(red(`atom-lite: ${message}\n`));
  process.exitCode = 1;
}

function message(text: string): void {
  process.stdout.write(text + "\n");
}

function parseFlags(
  args: string[],
): { flags: CommandFlags; positional: string[] } | undefined {
  const flags: CommandFlags = {
    local: false,
    approve: false,
    noApprove: false,
    dryRun: false,
    yes: false,
    json: false,
  };
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-l" || arg === "--local") flags.local = true;
    else if (arg === "--approve") flags.approve = true;
    else if (arg === "--no-approve") flags.noApprove = true;
    else if (arg === "--name") flags.name = args[++i];
    else if (arg === "--dry-run") flags.dryRun = true;
    else if (arg === "--yes") flags.yes = true;
    else if (arg === "--json") flags.json = true;
    else if (arg === "--lang") flags.lang = args[++i];
    else if (arg.startsWith("-")) {
      error(`unknown option ${arg}`);
      return undefined;
    } else positional.push(arg);
  }
  return { flags, positional };
}

async function confirmProjectTrust(scopes: string[]): Promise<boolean> {
  const { ProjectTrustPrompt } = await import("./trust-prompt.js");
  return new Promise((resolve) => {
    let settled = false;
    const prompt = new ProjectTrustPrompt(
      [
        {
          id: "extension",
          entryPath: process.cwd(),
          capabilities: [],
          scopes,
        },
      ],
      process.cwd(),
      (decision) => {
        settled = true;
        resolve(decision === "approve");
      },
      { title: "project extension needs approval" },
    );
    process.stdout.write(prompt.render(80).join("\n") + "\n");
    const stdin = process.stdin;
    const rawMode = typeof stdin.setRawMode === "function";
    if (rawMode) stdin.setRawMode(true);
    const onData = (data: Buffer) => {
      prompt.handleInput(data.toString("utf8"));
      if (settled) {
        stdin.off("data", onData);
        if (rawMode) stdin.setRawMode(false);
      }
    };
    stdin.on("data", onData);
  });
}

async function authorizeProject(
  scopes: string[],
  flags: CommandFlags,
): Promise<boolean> {
  if (isProjectTrusted(process.cwd())) return true;
  if (flags.noApprove) {
    error("project is not trusted; pass --approve to allow project changes");
    return false;
  }
  if (flags.approve || (flags.yes && process.stdin.isTTY)) {
    trustProject(process.cwd());
    return true;
  }
  if (process.stdin.isTTY) {
    if (await confirmProjectTrust(scopes)) {
      trustProject(process.cwd());
      return true;
    }
    error("project approval denied");
    return false;
  }
  error("project is not trusted; pass --approve to allow project changes");
  return false;
}

function scopeLabel(scopes: string[], legacy: boolean): string {
  return legacy || scopes.length === 0 ? "legacy-unscoped" : scopes.join(", ");
}

async function installFrom(
  verb: "install" | "link",
  args: string[],
): Promise<void> {
  const parsed = parseFlags(args);
  if (!parsed) return;
  const { flags, positional } = parsed;
  const source = positional[0];
  if (!source) {
    error(
      `extension ${verb} requires a ${verb === "link" ? "path" : "source"}`,
    );
    return;
  }
  progress(`${verb === "link" ? "Linking" : "Installing"} ${source}...`);
  const scope = flags.local ? "project" : "user";
  let plan;
  try {
    plan = planLocalInstall({
      source,
      cwd: process.cwd(),
      scope,
      name: flags.name,
    });
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return;
  }
  if (!flags.dryRun && scope === "project") {
    if (!(await authorizeProject(plan.scopes, flags))) return;
  }
  const result = installLocal({
    source,
    cwd: process.cwd(),
    scope,
    name: flags.name,
    dryRun: flags.dryRun,
  });
  if (flags.dryRun) {
    message(`Would ${verb} ${result.plan.id} (${result.plan.source})`);
    message(`Target: ${join(installedDir(scope), result.plan.id)}`);
    message(`Scopes: ${scopeLabel(result.plan.scopes, result.plan.legacy)}`);
    return;
  }
  if (result.noop) {
    success(
      `${result.plan.id} is already ${verb === "link" ? "linked" : "installed"} (${result.plan.source})`,
    );
    return;
  }
  success(
    `${verb === "link" ? "Linked" : "Installed"} ${result.plan.id} (${result.plan.source}) — ${scopeLabel(result.plan.scopes, result.plan.legacy)}`,
  );
}

function install(args: string[]): Promise<void> {
  return installFrom("install", args);
}

function link(args: string[]): Promise<void> {
  return installFrom("link", args);
}

function scaffold(args: string[]): void {
  const parsed = parseFlags(args);
  if (!parsed) return;
  const name = parsed.positional[0];
  if (!name) {
    error("extension new requires a name");
    return;
  }
  const language = parsed.flags.lang ?? "ts";
  if (language !== "ts" && language !== "lua") {
    error(`unsupported language ${language}; use ts or lua`);
    return;
  }
  let result;
  try {
    result = scaffoldExtension(name, language, process.cwd());
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return;
  }
  success(`Created ${name} (${language}) at ${result.dir}`);
  message(`Run: atom-lite extension test ${result.fixture}`);
}

function list(flags: CommandFlags): void {
  const declarations = readDeclarations();
  if (flags.json) {
    message(JSON.stringify(declarations, null, 2));
    return;
  }
  if (declarations.length === 0) {
    message("No extensions installed.");
    return;
  }
  for (const declaration of declarations) {
    message(
      `${declaration.id}\t${declaration.source}\t${declaration.scope}\t${declaration.enabled ? "enabled" : "disabled"}${declaration.pin ? `\t${declaration.pin}` : ""}`,
    );
  }
}

async function remove(args: string[]): Promise<void> {
  const parsed = parseFlags(args);
  if (!parsed) return;
  const { flags, positional } = parsed;
  const target = positional[0];
  if (!target) {
    error("extension remove requires an id or source");
    return;
  }
  const found = findInstalled(target);
  if (!found) {
    message(`No installed extension matching ${target}.`);
    return;
  }
  if (found.declaration.scope === "project") {
    if (!(await authorizeProject([], flags))) return;
  }
  const removed = removeInstalled(target);
  if (removed) success(`Removed ${removed.id}`);
}

function toggle(subcommand: string, args: string[]): void {
  const parsed = parseFlags(args);
  if (!parsed) return;
  const id = parsed.positional[0];
  if (!id) {
    error(`extension ${subcommand} requires an id`);
    return;
  }
  if (!setInstalledEnabled(id, subcommand === "enable")) {
    error(`no installed extension matching ${id}`);
    return;
  }
  success(`${subcommand === "enable" ? "Enabled" : "Disabled"} ${id}`);
}

async function doctor(json: boolean): Promise<void> {
  const loader = new ExtensionLoader({
    cwd: process.cwd(),
    agentDir: defaultAgentDir(),
    userDir: join(userConfigDir(), "extensions"),
  });
  await loader.loadAll().catch(() => {});
  message(json ? loader.doctorJson() : loader.doctor());
}

export async function runExtensionCommand(args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand || rest.includes("--help") || subcommand === "--help") {
    message(HELP);
    return;
  }
  if (subcommand === "install") return install(rest);
  if (subcommand === "link") return link(rest);
  if (subcommand === "new") return scaffold(rest);
  if (subcommand === "remove" || subcommand === "uninstall")
    return remove(rest);
  if (subcommand === "list") {
    const parsed = parseFlags(rest);
    if (parsed) list(parsed.flags);
    return;
  }
  if (subcommand === "enable" || subcommand === "disable")
    return toggle(subcommand, rest);
  if (subcommand === "doctor") {
    const parsed = parseFlags(rest);
    if (parsed) await doctor(parsed.flags.json);
    return;
  }
  error(`unknown extension subcommand ${subcommand}`);
  message(HELP);
}
