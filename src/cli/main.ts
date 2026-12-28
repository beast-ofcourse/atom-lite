#!/usr/bin/env node
// Keep this bootstrap dependency-free so `--version`/`--help` do not pay for
// loading providers, tools, zod and the TUI.
const args = process.argv.slice(2);
if (args.includes("--version")) {
  const { VERSION } = await import("../version.js");
  process.stdout.write(VERSION + "\n");
} else if (args.includes("--help")) {
  process.stdout.write(
    "atom-lite [task] [--provider NAME] [--model MODEL] [--continue] [--session ID] [--list-sessions] [--search-sessions QUERY] [--no-tools] [--json] [--theme NAME] [--no-color] [-e PATH|SOURCE] [--version] [--help]\n" +
      "atom-lite install <source> [flags]   install an extension (npm:, git:, owner/repo, path)\n" +
      "atom-lite remove|uninstall <id|source>  remove an installed extension\n" +
      "atom-lite extension <install|link|new|remove|uninstall|list|update|enable|disable|doctor|test> [source|id] [flags]\n" +
      "atom-lite extension test <path>  run an extension fixture without a provider\n" +
      "atom-lite export [session-id] [--format md|json|html] [--out path] [--force] [--no-redact]\n",
  );
} else {
  // An exclusive listing invocation never needs the full CLI import graph.
  const sessionList = args.some(
    (arg) => arg === "--list-sessions" || arg === "--search-sessions",
  )
    ? await import("./session-list.js")
    : undefined;
  const request = sessionList?.detectSessionListRequest(args);
  if (sessionList && request) {
    sessionList.runSessionListRequest(request);
  } else {
    try {
      const { run } = await import("./app.js");
      await run(args);
    } catch (err) {
      process.stderr.write(
        `atom-lite: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    }
  }
}
