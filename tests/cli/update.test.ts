// Contract: the self-update check compares the running version against the npm
// registry, caches the answer for a day, never throws on network failure, picks
// the installer that owns the running install, and streams installer output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkForUpdate,
  compareVersions,
  fetchLatestVersion,
  isManagedInstall,
  readUpdateCache,
  resolveInstallCommand,
  runInstaller,
  runningEntryPath,
  updateCheckAllowed,
  writeUpdateCache,
} from "../../dist/cli/update.js";

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, json: async () => body } as Response;
}

function tempCache(): string {
  return join(mkdtempSync(join(tmpdir(), "update-cache-")), "check.json");
}

test("compareVersions orders releases, prefixes, and prereleases", () => {
  assert.equal(compareVersions("1.0.7", "1.0.7"), 0);
  assert.ok(compareVersions("1.0.8", "1.0.7") > 0);
  assert.ok(compareVersions("1.0.7", "1.0.8") < 0);
  assert.ok(compareVersions("v2.0.0", "1.9.9") > 0);
  assert.ok(compareVersions("1.10.0", "1.9.9") > 0);
  assert.ok(compareVersions("1.2.0-rc.1", "1.2.0") < 0);
  assert.ok(compareVersions("1.2.0", "1.2.0-rc.1") > 0);
});

test("fetchLatestVersion reads the registry version and never throws", async () => {
  const seen: string[] = [];
  const fetchImpl = (async (url: string) => {
    seen.push(String(url));
    return jsonResponse({ version: "9.9.9" });
  }) as unknown as typeof fetch;
  assert.equal(await fetchLatestVersion(fetchImpl), "9.9.9");
  assert.match(seen[0], /^https:\/\/registry\.npmjs\.org\/atom-lite/);

  assert.equal(
    await fetchLatestVersion((async () => jsonResponse({}, false)) as any),
    undefined,
  );
  assert.equal(
    await fetchLatestVersion((async () => {
      throw new Error("offline");
    }) as any),
    undefined,
  );
  assert.equal(
    await fetchLatestVersion((async () =>
      jsonResponse({ version: 42 })) as any),
    undefined,
  );
});

test("the update cache is reused while fresh and ignored once stale", () => {
  const path = tempCache();
  writeUpdateCache("1.5.0", path, 1000);
  assert.deepEqual(readUpdateCache(path, 1000 + 60_000), {
    checkedAt: 1000,
    latest: "1.5.0",
  });
  assert.equal(readUpdateCache(path, 1000 + 25 * 60 * 60 * 1000), undefined);

  writeFileSync(path, "{not json");
  assert.equal(readUpdateCache(path), undefined);
});

test("checkForUpdate fetches once per ttl and only reports a newer version", async () => {
  const path = tempCache();
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return jsonResponse({ version: "2.0.0" });
  }) as any;

  assert.equal(
    await checkForUpdate({
      current: "1.0.0",
      fetchImpl,
      cachePath: path,
      now: 1000,
    }),
    "2.0.0",
  );
  assert.equal(calls, 1);

  // A fresh cache answers without another request.
  assert.equal(
    await checkForUpdate({
      current: "1.0.0",
      fetchImpl,
      cachePath: path,
      now: 2000,
    }),
    "2.0.0",
  );
  assert.equal(calls, 1);

  // No hint when the running version is already the latest.
  assert.equal(
    await checkForUpdate({
      current: "2.0.0",
      fetchImpl,
      cachePath: path,
      now: 2000,
    }),
    undefined,
  );
});

test("the update check is enabled by config and disabled by env", () => {
  assert.equal(updateCheckAllowed({}, true), true);
  assert.equal(updateCheckAllowed({}, false), false);
  assert.equal(
    updateCheckAllowed({ ATOM_LITE_NO_UPDATE_CHECK: "1" }, true),
    false,
  );
  assert.equal(
    updateCheckAllowed({ ATOM_LITE_NO_UPDATE_CHECK: "0" }, true),
    true,
  );
  assert.equal(updateCheckAllowed({ NO_UPDATE_NOTIFIER: "1" }, true), false);
});

test("only package installs are managed", () => {
  assert.equal(
    isManagedInstall("/usr/lib/node_modules/atom-lite/dist/cli/main.js"),
    true,
  );
  assert.equal(
    isManagedInstall(
      "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\atom-lite\\dist\\cli\\main.js",
    ),
    true,
  );
  assert.equal(
    isManagedInstall("/home/me/Atom-home/Atom-lite/dist/cli/main.js"),
    false,
  );
  assert.equal(isManagedInstall(""), false);
});

test("runningEntryPath resolves a bin symlink into the package", () => {
  const root = mkdtempSync(join(tmpdir(), "update-entry-"));
  const packageMain = join(
    root,
    "node_modules",
    "atom-lite",
    "dist",
    "cli",
    "main.js",
  );
  mkdirSync(dirname(packageMain), { recursive: true });
  writeFileSync(packageMain, "#!/usr/bin/env node\n");
  const bin = join(root, "bin", "atom-lite");
  mkdirSync(dirname(bin), { recursive: true });
  symlinkSync(packageMain, bin);

  assert.equal(runningEntryPath(["node", bin]), packageMain);
  assert.equal(runningEntryPath(["node"]), "");
  const missing = join(root, "missing.js");
  assert.equal(runningEntryPath(["node", missing]), missing);
});

test("the installer follows the package manager that owns the install", () => {
  assert.deepEqual(
    resolveInstallCommand("/usr/lib/node_modules/atom-lite/dist/cli/main.js"),
    { command: "npm", args: ["install", "-g", "atom-lite@latest"] },
  );
  assert.deepEqual(
    resolveInstallCommand(
      "/home/me/.bun/install/global/node_modules/atom-lite/dist/cli/main.js",
    ),
    { command: "bun", args: ["add", "-g", "atom-lite@latest"] },
  );
  assert.deepEqual(
    resolveInstallCommand(
      "/home/me/.local/share/pnpm/global/5/node_modules/atom-lite/dist/cli/main.js",
    ),
    { command: "pnpm", args: ["add", "-g", "atom-lite@latest"] },
  );
  assert.deepEqual(
    resolveInstallCommand(
      "/home/me/.config/yarn/global/node_modules/atom-lite/dist/cli/main.js",
    ),
    { command: "yarn", args: ["global", "add", "atom-lite@latest"] },
  );

  const npx = resolveInstallCommand(
    "/home/me/.npm/_npx/abc123/node_modules/atom-lite/dist/cli/main.js",
  );
  assert.equal(npx.command, "");
  assert.match(npx.message ?? "", /npx atom-lite@latest/);
});

test("runInstaller streams output and resolves the exit code", async () => {
  const lines: string[] = [];
  const code = await runInstaller(
    {
      command: process.execPath,
      args: ["-e", "console.log('one'); console.error('two')"],
    },
    (line) => lines.push(line),
  );
  assert.equal(code, 0);
  assert.ok(lines.includes("one"), lines.join("|"));
  assert.ok(lines.includes("two"), lines.join("|"));

  assert.equal(
    await runInstaller(
      { command: process.execPath, args: ["-e", "process.exit(3)"] },
      () => {},
    ),
    3,
  );
  assert.equal(
    await runInstaller(
      { command: "atom-lite-no-such-binary", args: [] },
      () => {},
    ),
    null,
  );
});
