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
      "atom-lite extension <install|link|new|remove|uninstall|list|update|enable|disable|doctor|test> [source|id] [flags]\n" +
      "atom-lite extension test <path>  run an extension fixture without a provider\n",
  );
} else {
  const wantsSessionList = args.some(
    (arg) => arg === "--list-sessions" || arg === "--search-sessions",
  );
  let listed = false;
  if (wantsSessionList) {
    const sessionList = await import("./session-list.js");
    const request = sessionList.detectSessionListRequest(args);
    if (request) {
      sessionList.runSessionListRequest(request);
      listed = true;
    }
  }
  if (!listed) {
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
