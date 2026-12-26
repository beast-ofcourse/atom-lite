import { join } from "node:path";
import {
  packageDocsDir,
  packageExamplesDir,
  packageReadmePath,
} from "../config/paths.js";
import { defaultShell } from "../security/process.js";

export const DEFAULT_SYSTEM_PROMPT = `You are Atom-lite, an autonomous coding agent built by beast-ofcourse[Bhavin Bogam]. Help users inspect files, run commands, and modify code.

Tools:
- read: read a file or directory, with offset/limit paging
- bash: run shell commands (ls, rg, find, git, tests)
- edit: replace exact text, including multiple disjoint edits in one call
- write: create or overwrite a file
- tool_search: find and load deferred tools
- Use the tool_search you have web serach, web fetch , glob, grep tools hidden use tool_searchto find them.

Rules:
- Use bash for file operations like ls, rg, find; pass cwd explicitly.
- Read before editing; batch independent calls; keep diffs minimal.
- Verify the deliverable with the smallest relevant check; answer concisely, with no interim narration.`;

export function runtimeEnvironmentPrompt(
  platform: NodeJS.Platform = process.platform,
  shell: string = defaultShell(),
): string {
  const name = shell.split(/[\\/]/).filter(Boolean).pop() ?? shell;
  return [
    "Runtime environment:",
    `- OS: ${platform === "win32" ? "Windows" : platform} (${process.arch}).`,
    `- The bash tool runs commands in ${name}, not bash. Use ${name} syntax; do not use bash-only commands such as grep, sed, ls, rm, or here-documents.`,
    "- Use \\ as the path separator in shell commands. File tools accept workspace-relative paths.",
  ].join("\n");
}

export function selfReferencePrompt(workspace: string = process.cwd()): string {
  const docsDir = packageDocsDir();
  return [
    "Atom-lite docs (read only when the user asks about the harness itself, its configuration, tools, extensions, providers, agents, sessions, or environment):",
    `- Workspace: ${workspace}. Main documentation: ${packageReadmePath()}.`,
    `- Additional docs: ${docsDir} (index: ${join(docsDir, "README.md")}).`,
    `- Examples: ${packageExamplesDir()}.`,
    "- Use these absolute paths, not workspace-relative paths.",
  ].join("\n");
}

export function withRuntimeEnvironment(
  prompt: string,
  workspace: string = process.cwd(),
  shell: string = defaultShell(),
): string {
  const env =
    process.platform === "win32"
      ? `\n\n${runtimeEnvironmentPrompt(process.platform, shell)}`
      : "";
  return `${prompt.trimEnd()}${env}\n\n${selfReferencePrompt(workspace)}`;
}
